import { describe, expect, it } from "vitest";
import { findResearchedDuplicate, isKnownDuplicate } from "../../src/services/duplicates.js";

type L = { id: string; email?: string; phone?: string; converted?: boolean };
function mk(leads: L[], researched: string[]) {
  const mirror = {
    query: async ({ search }: { search: string }) => ({ items: leads.filter((l) => (l.email ?? "").toLowerCase().includes(search)) }),
    byPhoneDigits: async (d: string[]) => leads.filter((l) => d.includes((l.phone ?? "").replace(/\D/g, "").slice(-10))),
  };
  return {
    stores: { leadMirror: mirror, research: { forLeads: async (ids: string[]) => Object.fromEntries(ids.map((i) => [i, researched.includes(i) ? [{ status: "done" }] : []])) } },
    config: { enrichment: { excludedStatuses: [], gate: { freeMailDomains: ["gmail.com"] } } },
    log: { warn: () => undefined },
  } as never;
}
describe("duplicate matcher hardening (bug 1)", () => {
  it("ignores role mailboxes and free-mail domains for the email match", async () => {
    const d = mk([{ id: "a", email: "info@acme.com" }, { id: "c", email: "x@gmail.com" }], ["a", "c"]);
    expect(await findResearchedDuplicate(d, { id: "b", email: "info@acme.com" })).toBeNull();
    expect(await findResearchedDuplicate(d, { id: "b", email: "x@gmail.com" })).toBeNull();
    const d2 = mk([{ id: "a", email: "jo@acme.com" }], ["a"]);
    expect(await isKnownDuplicate(d2, { id: "b", email: "jo@acme.com" })).toBe(true);
  });
  it("matches phone only when the number is on at most 2 leads", async () => {
    const two = mk([{ id: "a", phone: "9876543210" }], ["a"]);
    expect((await findResearchedDuplicate(two, { id: "b", phone: "+91 98765 43210" }))?.by).toBe("phone");
    const shared = mk([{ id: "a", phone: "9876543210" }, { id: "c", phone: "9876543210" }], ["a", "c"]);
    expect(await findResearchedDuplicate(shared, { id: "b", phone: "9876543210" })).toBeNull();
  });
});
