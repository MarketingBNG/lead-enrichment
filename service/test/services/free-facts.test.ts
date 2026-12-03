import { describe, expect, it } from "vitest";
import { freeFactsNote, loadFreeFacts, saveFreeFacts, withFreeFacts } from "../../src/services/free-facts.js";

describe("free Apollo / Clay facts", () => {
  it("fill only blank title and junk/blank company; Zoho values win", () => {
    const f = { title: "Group CEO", org: "Maitreya Medicare Ltd", at: "x" };
    expect(withFreeFacts({ title: "", company: "" }, f)).toMatchObject({ title: "Group CEO", company: "Maitreya Medicare Ltd" });
    expect(withFreeFacts({ title: "Manager", company: "Acme" }, f)).toEqual({ title: "Manager", company: "Acme" });
    expect(withFreeFacts({ title: null, company: "NA" }, { clay: { name: "Airson Digital" }, at: "x" })).toMatchObject({ company: "Airson Digital" });
    expect(freeFactsNote({ ...f, seniorPeople: 3 })).toContain("Apollo title: Group CEO at Maitreya Medicare Ltd");
  });
  it("are saved as one document and merged per lead", async () => {
    const m = new Map<string, string>();
    const deps = { stores: { kv: { get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: string) => { m.set(k, v); } } } } as never;
    await saveFreeFacts(deps, [{ id: "L1", title: "Founder" }], "t1");
    await saveFreeFacts(deps, [{ id: "L1", clay: { name: "Acme" } }, { id: "L2", org: "Zen" }], "t2");
    const all = await loadFreeFacts(deps);
    expect(all.L1).toMatchObject({ title: "Founder", clay: { name: "Acme" } });
    expect(all.L2?.org).toBe("Zen");
  });
});
