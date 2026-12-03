import { describe, expect, it } from "vitest";
import {
  ALLOC_PLAN_VERSION, capToday, defaultAllocConfig, leadTypeOf, migrateAllocConfig, pickRep, repLoads, rowFor,
  type AllocConfig, type Assignment, type LeadType, type Tier,
} from "../../src/core/allocation.js";
import { allocationSweep, loadAll, loadConfig, saveConfig } from "../../src/services/allocation.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

const NOW = new Date("2026-12-03T06:00:00Z"); // 11:30 IST, 3 Dec
/** An assignment given to `rep` in `rowId` at `at` (with the "assigned" event that the loads count). */
const asg = (rep: string, at: string, rowId = "b_meta", id = `${rep}-${at}-${Math.random()}`): Assignment => ({
  leadId: id, tier: "B", leadType: "meta", rowId, rep, assignedAt: at, slaDueAt: at, reassignAt: at, missedBy: [], warned: {}, overrides: 0,
  log: [{ at, kind: "assigned", rep, rowId }], calls: [],
});

describe("revised allocation plan (CFO3, Dec 2026)", () => {
  it("routes each source and tier to the plan's reps", () => {
    const cfg = defaultAllocConfig();
    const reps = (tier: Tier, type: LeadType) => rowFor(cfg, tier, type)!.reps;
    expect(reps("A", "meta")).toEqual(["prateek", "ravi"]);
    expect(reps("A", "form")).toEqual(["prateek", "ravi"]);
    expect(reps("B", "meta")).toEqual(["prateek", "ravi", "debesh", "narpat", "hemlata", "madhu"]);
    expect(reps("C", "meta")).toEqual(["prateek", "ravi", "madhu", "debesh", "narpat", "hemlata"]);
    expect(reps("A", "linkedin")).toEqual(["amit", "sadhana"]);
    expect(reps("C", "linkedin")).toEqual(["sadhana", "amit", "sadhana", "ravi"]); // Sadhana twice in the plan: a double share
    expect(reps("B", "google")).toEqual(["ravi"]);
    expect(reps("C", "google")).toEqual(["kansingh"]);
    for (const t of ["A", "B", "C"] as const) {
      expect(reps(t, "website")).toEqual(["hardik"]);
      expect(reps(t, "other")).toEqual(["hardik"]);
      expect(reps(t, "direct")).toEqual(["sadhana"]);
      expect(reps(t, "canada")).toEqual(["nikhil"]);
    }
    expect(cfg.rows.every((r) => r.fewestThisMonth && r.reassignMin === 60)).toBe(true);
  });

  it("lead type from real Zoho sources (spellings, underscores, calls, partners)", () => {
    const t = (source: string | undefined, services: string[] = []) => leadTypeOf({ tier: "B", source, services, text: "" });
    expect(t("Trademark_Meta")).toBe("meta");
    expect(t("Meta-VCFO")).toBe("meta");
    expect(t("Whatsapp NG")).toBe("meta");
    expect(t("LinkediIn")).toBe("linkedin");
    expect(t("VCFO linkdin")).toBe("linkedin");
    expect(t("Cold Call")).toBe("direct");
    expect(t("Phone Call")).toBe("direct");
    expect(t("Sales Mail Alias")).toBe("direct");
    expect(t("Partner Reference")).toBe("direct");
    expect(t("Partner")).toBe("direct");
    expect(t("Seminar Partner")).toBe("other"); // an event, not a referral partner
    expect(t("Trademark - Landingpage")).toBe("website");
    expect(t("Metalworks Expo")).toBe("other"); // "meta" only as its own word
  });

  it("in each row the next lead goes to whoever has the fewest leads FROM THAT ROW this month (other rows do not count)", () => {
    const cfg = defaultAllocConfig();
    const row = rowFor(cfg, "A", "meta")!;
    expect(pickRep(cfg, row, "A", {}, [], repLoads([], NOW)).rep).toBe("prateek");
    // Ravi has many Meta C leads this month, Prateek one Meta A lead: in Meta A, Ravi has fewer
    const all = [asg("prateek", "2026-12-01T06:00:00Z", "a_meta"), ...[1, 2, 3].map((i) => asg("ravi", `2026-12-0${i}T05:00:00Z`, "c_meta"))];
    expect(pickRep(cfg, row, "A", {}, [], repLoads(all, NOW)).rep).toBe("ravi");
    // last month's leads do not count
    expect(pickRep(cfg, row, "A", {}, [], repLoads([asg("prateek", "2026-11-30T06:00:00Z", "a_meta")], NOW)).rep).toBe("prateek");
  });

  it("a rep listed twice gets a double share (Tier C LinkedIn: Sadhana about half)", () => {
    const cfg = defaultAllocConfig();
    const row = rowFor(cfg, "C", "linkedin")!;
    const all: Assignment[] = [];
    for (let i = 0; i < 40; i++) {
      const at = new Date(Date.parse("2026-12-02T05:00:00Z") + i * 60_000).toISOString();
      const p = pickRep(cfg, row, "C", {}, [], repLoads(all, new Date(at)));
      all.push(asg(p.rep!, at, "c_linkedin"));
    }
    const n = (k: string) => all.filter((a) => a.rep === k).length;
    expect(n("sadhana")).toBe(20);
    expect(n("amit")).toBe(10);
    expect(n("ravi")).toBe(10);
  });

  it("4.5 a day alternates 4 and 5 (117 in 26 working days on average)", () => {
    expect([1, 2, 3, 4].map((d) => capToday(4.5, `2026-12-0${d}`))).toEqual([4, 5, 4, 5]);
    expect(capToday(5, "2026-12-01")).toBe(5);
    const cfg = defaultAllocConfig();
    const row = rowFor(cfg, "C", "meta")!;
    // 3 Dec (odd day): Debesh may take 4. With 4 today he is done and the lead goes to Prateek or Ravi (overflow, fewest in the row first).
    const today = "2026-12-03T05:00:00Z";
    const all = [...Array(4)].map(() => asg("debesh", today, "c_meta"));
    for (const k of ["prateek", "ravi", "madhu", "narpat", "hemlata"]) for (let i = 0; i < 9; i++) all.push(asg(k, "2026-12-01T05:00:00Z", "c_meta"));
    all.push(asg("prateek", "2026-12-02T05:00:00Z", "c_meta"));
    const p = pickRep(cfg, row, "C", {}, [], repLoads(all, NOW));
    expect(p.rep).toBe("ravi");
    expect(p.skipped).toContainEqual({ rep: "debesh", why: "at_daily_cap" });
    expect(pickRep(cfg, row, "C", {}, [], repLoads(all.slice(1), NOW)).rep).toBe("debesh"); // 3 today: under the cap
  });

  it("a lead moved away after a miss still counts for the rep who missed it (ignoring leads is never rewarded)", () => {
    const a = asg("madhu", "2026-12-03T04:00:00Z", "b_meta");
    a.log.push({ at: "2026-12-03T05:00:00Z", kind: "miss", rep: "madhu" }, { at: "2026-12-03T05:00:00Z", kind: "reassigned", rep: "ravi", rowId: "b_meta" });
    a.rep = "ravi"; a.assignedAt = "2026-12-03T05:00:00Z";
    const l = repLoads([a], NOW);
    expect(l.byRow.b_meta).toEqual({ madhu: 1, ravi: 1 });
    expect(l.today).toEqual({ madhu: 1, ravi: 1 });
  });

  it("the sweep's moves count toward the new rep at once, so two misses in one pass spread out", async () => {
    const t = makeTestDeps({ now: "2026-12-03T06:00:00Z" });
    await saveConfig(t.deps, { ...defaultAllocConfig(), enabled: true });
    const due = "2026-12-03T05:00:00Z";
    const mk = (id: string): Assignment => ({ ...asg("prateek", "2026-12-03T04:00:00Z", "a_meta", id), tier: "A", reassignAt: due, slaDueAt: due, leadName: id });
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ X1: mk("X1"), X2: mk("X2") }));
    await allocationSweep(t.deps);
    const all = await loadAll(t.deps);
    expect([all.X1!.rep, all.X2!.rep]).toEqual(["ravi", "ravi"]); // only Ravi is left in Meta A after Prateek missed both
    expect(all.X1!.log.some((e) => e.kind === "miss" && e.rep === "prateek")).toBe(true);
  });

  it("a saved config from before the plan takes the new rows once and keeps the reps' settings", () => {
    const old: AllocConfig = { ...previousAllocConfig(), planVersion: undefined, version: 7, enabled: true };
    old.reps.find((r) => r.key === "ravi")!.email = "ravi@x.com";
    old.reps.find((r) => r.key === "hemlata")!.status = "leave";
    const { cfg, changed } = migrateAllocConfig(old);
    expect(changed).toBe(true);
    expect(cfg.enabled).toBe(true);
    expect(cfg.version).toBe(8);
    expect(cfg.planVersion).toBe(ALLOC_PLAN_VERSION);
    expect(cfg.rows).toEqual(defaultAllocConfig().rows);
    expect(cfg.reps.find((r) => r.key === "ravi")!.email).toBe("ravi@x.com");
    expect(cfg.reps.find((r) => r.key === "hemlata")).toMatchObject({ status: "leave", dailyCap: 4.5 });
    expect(cfg.reps.map((r) => r.key)).toEqual(expect.arrayContaining(["debesh", "narpat", "amit", "nafis"]));
    expect(migrateAllocConfig(cfg).changed).toBe(false); // once only: later manager edits stay
    // version 2 (the first release of the plan, which a loading bug could stamp on old rows) is re-applied too
    expect(migrateAllocConfig({ ...old, planVersion: 2 }).changed).toBe(true);
  });

  it("loadConfig upgrades a STORED old config (the defaults' plan version must not hide it)", async () => {
    const t = makeTestDeps();
    const { planVersion: _p, ...old } = { ...previousAllocConfig(), enabled: true };
    await t.deps.stores.kv.set("alloc:config", JSON.stringify(old));
    const cfg = await loadConfig(t.deps);
    expect(cfg.planVersion).toBe(ALLOC_PLAN_VERSION);
    expect(cfg.rows.map((r) => r.id)).toEqual(defaultAllocConfig().rows.map((r) => r.id));
    expect(cfg.enabled).toBe(true);
    expect(JSON.parse((await t.deps.stores.kv.get("alloc:config"))!).planVersion).toBe(ALLOC_PLAN_VERSION); // saved once
  });
});
