import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { decide, DEFAULT_OLD_LEADS, type OldLeadFacts, type OldMove } from "../../src/core/old-leads.js";
import { defaultAllocConfig } from "../../src/core/allocation.js";
import { saveConfig } from "../../src/services/allocation.js";
import { leadMirrorSync } from "../../src/services/lead-mirror.js";
import { movedTo, oldLeadsIdle, oldLeadsPass, readOldState } from "../../src/services/old-leads.js";
import { leadTypeOf } from "../../src/core/allocation.js";

const NOW = new Date("2026-12-04T06:00:00Z");
const TODAY = "2026-12-04";
const R = { ...DEFAULT_OLD_LEADS, enabled: true };
const base: OldLeadFacts = { id: "L", status: "Untouched Lead", createdAt: "2026-12-02T05:00:00Z", markedAt: null, lastContactAt: null, called: false, followUpAt: null, ownerRep: "prateek", allocated: false };
const d = (f: Partial<OldLeadFacts>, moves: OldMove[] = []) => decide({ ...base, ...f }, R, moves, NOW, TODAY);

describe("old-lead rules", () => {
  it("Untouched: moves 24 hours after it was added, never when called, never before the start date or while allocation has it", () => {
    expect(d({})).toMatchObject({ move: true, rule: "untouched", to: "next_in_row" });
    expect(d({ called: true })).toMatchObject({ move: false, why: "called" });
    expect(d({ createdAt: "2026-12-04T00:00:00Z" })).toMatchObject({ move: false, why: "not_yet" });
    expect(d({ createdAt: "2026-10-20T05:00:00Z" })).toMatchObject({ move: false, why: "not_old" });
    expect(d({ allocated: true })).toMatchObject({ move: false, why: "allocated" });
    // after a move the 24 hours start again
    const m: OldMove = { rule: "untouched", round: 1, from: "z1", to: "z2", toRep: "ravi", at: "2026-12-04T00:00:00Z" };
    expect(d({}, [m])).toMatchObject({ move: false, why: "not_yet" });
    expect(decide({ ...base }, R, [m], new Date("2026-12-05T01:00:00Z"), "2026-12-05")).toMatchObject({ move: true, round: 2 });
  });

  it("Dead / Lead Lost: to Hardik 24 hours after marked, only if marked since the start date, once", () => {
    const dead = { status: "Dead Lead", markedAt: "2026-11-20T05:00:00Z" };
    expect(d(dead)).toMatchObject({ move: true, rule: "dead", to: "hardik" });
    expect(d({ ...dead, markedAt: null })).toMatchObject({ move: false, why: "marked_unknown" });
    expect(d({ ...dead, markedAt: "2026-10-31T05:00:00Z" })).toMatchObject({ move: false, why: "not_old" });
    expect(d({ ...dead, markedAt: "2026-12-04T01:00:00Z" })).toMatchObject({ move: false, why: "not_yet" });
    expect(d({ ...dead, ownerRep: "hardik" })).toMatchObject({ move: false, why: "already_owner" });
    expect(d(dead, [{ rule: "dead", round: 1, from: null, to: "h", toRep: "hardik", at: "2026-11-22T00:00:00Z" }])).toMatchObject({ move: false, why: "already_moved" });
    expect(d({ status: "Lead Lost", markedAt: "2026-11-25T05:00:00Z" })).toMatchObject({ move: true, rule: "lost", to: "hardik" });
  });

  it("Follow-up: 90+ days without contact to KanSingh, then Hardik after 7 more days; a planned task keeps it", () => {
    const fu = { status: "Follow-up", lastContactAt: "2026-08-01T00:00:00Z" };
    expect(d(fu)).toMatchObject({ move: true, rule: "followup", round: 1, to: "kansingh" });
    expect(d({ ...fu, lastContactAt: "2026-11-01T00:00:00Z" })).toMatchObject({ move: false, why: "contacted" });
    expect(d({ ...fu, followUpAt: "2026-12-10" })).toMatchObject({ move: false, why: "has_task" });
    const r1: OldMove = { rule: "followup", round: 1, from: "z", to: "k", toRep: "kansingh", at: "2026-11-25T00:00:00Z" };
    expect(d({ ...fu, ownerRep: "kansingh" }, [r1])).toMatchObject({ move: true, round: 2, to: "hardik" });
    expect(d({ ...fu, ownerRep: "kansingh", lastContactAt: "2026-11-30T00:00:00Z" }, [r1])).toMatchObject({ move: false, why: "contacted" });
    expect(d({ ...fu, ownerRep: "kansingh" }, [{ ...r1, at: "2026-12-01T00:00:00Z" }])).toMatchObject({ move: false, why: "not_yet" });
  });
});

describe("old-lead moves (pass)", () => {
  function setup(readOnly = true) {
    const t = setupEnrichment({});
    t.clock.set?.(NOW.toISOString());
    const crm = t.deps.crm as unknown as Record<string, unknown>;
    crm.readOnly = readOnly;
    crm.statusHistory = async (id: string) => (id.startsWith("D") ? [{ at: "2026-11-20T05:00:00.000Z", from: "Untouched Lead", to: "Dead Lead", by: "Rep" }] : []);
    const ids: Record<string, string> = { prateek: "z_prateek", ravi: "z_ravi", hardik: "z_hardik", kansingh: "z_kansingh", madhu: "z_madhu", debesh: "z_debesh", narpat: "z_narpat", hemlata: "z_hemlata" };
    const cfg = defaultAllocConfig();
    cfg.reps = cfg.reps.map((r) => (ids[r.key] ? { ...r, zohoUserId: ids[r.key] } : r));
    cfg.oldLeads = { enabled: true };
    const lead = (id: string, over: Record<string, unknown>) =>
      t.crm.addLead({ id, lastName: `L ${id}`, company: `Co ${id}`, createdAt: "2026-12-01T05:00:00.000Z", modifiedAt: "2026-12-01T05:00:00.000Z", ...over } as never);
    return { ...t, cfg, lead };
  }

  it("moves the due leads within the caps, to linked people only, and lists them on the receiver's Today", async () => {
    const t = setup();
    if (!t.clock.set) return; // the test clock cannot be set: covered by the rule tests above
    await saveConfig(t.deps, t.cfg);
    t.lead("U1", { rawStatus: "Untouched Lead", ownerId: "z_prateek", leadSource: "ig" });
    t.lead("UC", { rawStatus: "Untouched Lead", ownerId: "z_prateek", leadSource: "ig" }); // called: stays
    t.lead("D1", { rawStatus: "Dead Lead", ownerId: "z_ravi", modifiedAt: "2026-11-20T05:00:00.000Z" });
    for (let i = 0; i < 6; i++) t.lead(`F${i}`, { rawStatus: "Follow-up", ownerId: "z_ravi", lastActivityAt: "2026-07-01T00:00:00.000Z", modifiedAt: "2026-07-01T00:00:00.000Z", createdAt: "2026-06-01T00:00:00.000Z" });
    const crm = t.deps.crm as unknown as Record<string, unknown>;
    crm.callSummary = async (ids?: string[]) => (!ids || ids.includes("UC") ? { UC: { count: 1, first: "2026-12-01T06:00:00.000Z", last: "2026-12-01T06:00:00.000Z" } } : {});
    crm.callsChangedAfter = async () => ({ items: [], nextCursor: null });
    await leadMirrorSync(t.deps);
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps); // call + task passes; the old-lead pass starts in the background
    await new Promise((r) => setTimeout(r, 50)); // let the background pass start (its module loads asynchronously)
    await oldLeadsIdle();
    const p = await oldLeadsPass(t.deps, true);
    const owner = (id: string) => (t.crm.leads.get(id) as { ownerId?: string }).ownerId;
    expect(owner("UC")).toBe("z_prateek");
    expect(owner("U1")).not.toBe("z_prateek"); // next person in the Meta row
    expect(owner("D1")).toBe("z_hardik");
    expect([0, 1, 2, 3, 4, 5].map((i) => owner(`F${i}`)).filter((o) => o === "z_kansingh")).toHaveLength(5); // 5 a day
    // the sync's own run (switched on) already moved them; this pass sees 5 waiting for round 2 and 1 held back by today's cap
    expect(p.counts.followup).toMatchObject({ due: 1, waiting: 5 });
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps); // the copy sees the new owners ("moved to you" lists only leads still theirs)
    expect((await movedTo(t.deps, "hardik")).map((m) => m.leadId)).toEqual(["D1"]);
    expect((await readOldState(t.deps)).moves.D1![0]).toMatchObject({ rule: "dead", from: "z_ravi", toRep: "hardik" });
  });

  it("never moves anything when Zoho is writable (owner changes must stay inside Sales OS)", async () => {
    const t = setup(false);
    await saveConfig(t.deps, t.cfg);
    t.lead("D2", { rawStatus: "Dead Lead", ownerId: "z_ravi", modifiedAt: "2026-11-20T05:00:00.000Z" });
    await leadMirrorSync(t.deps);
    await new Promise((r) => setTimeout(r, 50));
    await oldLeadsIdle();
    const p = await oldLeadsPass(t.deps, true);
    expect(p.readOnly).toBe(false);
    expect((t.crm.leads.get("D2") as { ownerId?: string }).ownerId).toBe("z_ravi");
  });
});

describe("old-lead moves: robustness", () => {
  it("a lead with no Zoho source belongs to the Meta rows, not the website row", () => {
    expect(leadTypeOf({ tier: "C", source: "", services: [], text: "" })).toBe("form");
    expect(leadTypeOf({ tier: "C", source: "unknown", services: [], text: "" })).toBe("form");
  });

  it("one lead that cannot be moved is skipped; the others still move; moved-on leads leave 'moved to you'", async () => {
    const t = setupEnrichment({});
    t.clock.set?.(NOW.toISOString());
    if (!t.clock.set) return;
    const crm = t.deps.crm as unknown as Record<string, unknown>;
    crm.readOnly = true;
    crm.statusHistory = async () => [{ at: "2026-11-20T05:00:00.000Z", from: "Untouched Lead", to: "Dead Lead" }];
    const cfg = defaultAllocConfig();
    cfg.reps = cfg.reps.map((r) => (r.key === "hardik" ? { ...r, zohoUserId: "z_hardik" } : r));
    cfg.oldLeads = { enabled: false }; // run by hand below
    await saveConfig(t.deps, cfg);
    for (const id of ["DA", "DB", "DC"]) t.crm.addLead({ id, lastName: id, company: id, rawStatus: "Dead Lead", ownerId: "z_ravi", createdAt: "2026-11-01T05:00:00.000Z", modifiedAt: "2026-11-20T05:00:00.000Z" } as never);
    await leadMirrorSync(t.deps);
    const real = t.deps.crm.updateLead.bind(t.deps.crm);
    crm.updateLead = async (id: string, patch: never) => { if (id === "DA") throw new Error("gone"); return real(id, patch); };
    await saveConfig(t.deps, { ...cfg, oldLeads: { enabled: true } });
    await oldLeadsPass(t.deps, true);
    const owner = (id: string) => (t.crm.leads.get(id) as { ownerId?: string }).ownerId;
    expect([owner("DA"), owner("DB"), owner("DC")]).toEqual(["z_ravi", "z_hardik", "z_hardik"]);
    await leadMirrorSync(t.deps); // the copy sees the new owners
    expect((await movedTo(t.deps, "hardik")).map((m) => m.leadId).sort()).toEqual(["DB", "DC"]);
    // DB moved on to someone else by hand: no longer listed for Hardik
    t.crm.leads.set("DB", { ...t.crm.leads.get("DB")!, ownerId: "z_other", modifiedAt: new Date(NOW.getTime() + 60_000).toISOString() } as never);
    t.clock.advance(120_000);
    await leadMirrorSync(t.deps);
    expect((await movedTo(t.deps, "hardik")).map((m) => m.leadId)).toEqual(["DC"]);
  });
});
