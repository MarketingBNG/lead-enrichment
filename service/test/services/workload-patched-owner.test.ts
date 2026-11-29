import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { leadMirrorSync } from "../../src/services/lead-mirror.js";
import { ownerWorkload } from "../../src/services/sales-report.js";

describe("owner workload counts locally saved owner changes", () => {
  it("counts a lead under its patched owner", async () => {
    const t = setupEnrichment({ config: { enrichment: { leadMirror: {} } } });
    for (const id of ["a", "b"]) t.crm.addLead({ id, lastName: id, firstName: "F", company: id, ownerId: "rep_1", status: "Untouched Lead", createdAt: "2026-02-20T00:00:00.000Z", modifiedAt: "2026-01-01T00:00:00.000Z" } as never);
    await leadMirrorSync(t.deps);
    const crm = t.deps.crm as unknown as Record<string, unknown>;
    const patches = new Map([["b", { patch: { ownerId: "rep_2" } }]]);
    crm.leadPatchSnapshot = async () => patches;
    crm.applyLeadPatches = async (items: Array<{ id: string }>, snap: typeof patches) => items.map((l) => (snap.has(l.id) ? { ...l, ...snap.get(l.id)!.patch } : l));
    const w = await ownerWorkload(t.deps, true);
    expect(w.rows.find((r) => r.owner === "rep_1")?.open).toBe(1);
    expect(w.rows.find((r) => r.owner === "rep_2")?.open).toBe(1);
  });
});
