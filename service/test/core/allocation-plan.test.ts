import { describe, expect, it } from "vitest";
import { defaultAllocConfig, migrateAllocConfig, pickRep, repLoads, rowFor, type AllocConfig, type Assignment } from "../../src/core/allocation.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";

const NOW = new Date("2026-12-03T06:00:00Z"); // 11:30 IST
const asg = (rep: string, assignedAt: string): Assignment => ({ leadId: `${rep}-${assignedAt}`, tier: "B", leadType: "meta", rowId: "b_meta", rep, assignedAt, slaDueAt: assignedAt, reassignAt: assignedAt, missedBy: [], warned: {}, overrides: 0, log: [], calls: [] });

describe("revised allocation plan (CFO3, Dec 2026)", () => {
  it("routes each source and tier to the plan's reps", () => {
    const cfg = defaultAllocConfig();
    const reps = (tier: "A" | "B" | "C", type: Parameters<typeof rowFor>[2]) => rowFor(cfg, tier, type)!.reps;
    expect(reps("A", "meta")).toEqual(["prateek", "ravi"]);
    expect(reps("A", "form")).toEqual(["prateek", "ravi"]);
    expect(reps("B", "meta")).toEqual(["prateek", "ravi", "debesh", "narpat", "hemlata", "madhu"]);
    expect(reps("C", "meta")).toEqual(["prateek", "ravi", "madhu", "debesh", "narpat", "hemlata"]);
    expect(reps("A", "linkedin")).toEqual(["amit", "sadhana"]);
    expect(reps("C", "linkedin")).toEqual(["sadhana", "amit", "ravi"]);
    expect(reps("B", "google")).toEqual(["ravi"]);
    expect(reps("C", "google")).toEqual(["kansingh"]);
    for (const t of ["A", "B", "C"] as const) {
      expect(reps(t, "website")).toEqual(["hardik"]);
      expect(reps(t, "other")).toEqual(["hardik"]);
      expect(reps(t, "direct")).toEqual(["sadhana"]);
      expect(reps(t, "canada")).toEqual(["nikhil"]);
    }
    // every row: fewest leads this month, moves after 60 minutes
    expect(cfg.rows.every((r) => r.fewestThisMonth && r.reassignMin === 60)).toBe(true);
  });

  it("the next lead goes to whoever has the fewest leads this month (ties by row order)", () => {
    const cfg = defaultAllocConfig();
    const row = rowFor(cfg, "A", "meta")!;
    expect(pickRep(cfg, row, "A", {}, [], repLoads([], NOW)).rep).toBe("prateek");
    const loads = repLoads([asg("prateek", "2026-12-01T06:00:00Z"), asg("ravi", "2026-11-30T06:00:00Z")], NOW); // Ravi's was last month
    expect(pickRep(cfg, row, "A", {}, [], loads).rep).toBe("ravi");
  });

  it("Debesh, Narpat and Hemlata stop at 4.5 a day and their lead goes to Prateek or Ravi", () => {
    const cfg = defaultAllocConfig();
    const row = rowFor(cfg, "C", "meta")!;
    const today = "2026-12-03T05:00:00Z";
    // Debesh has the fewest this month but already 5 today
    const all = [...Array(5)].map(() => asg("debesh", today));
    for (const k of ["prateek", "ravi", "madhu", "narpat", "hemlata"]) for (let i = 0; i < 9; i++) all.push(asg(k, "2026-12-01T05:00:00Z"));
    all.push(asg("prateek", "2026-12-02T05:00:00Z"));
    const p = pickRep(cfg, row, "C", {}, [], repLoads(all, NOW));
    expect(p.rep).toBe("ravi"); // overflow: Prateek and Ravi, fewest first
    expect(p.skipped).toContainEqual({ rep: "debesh", why: "at_daily_cap" });
    // 4 today is under the cap
    expect(pickRep(cfg, row, "C", {}, [], repLoads(all.slice(1), NOW)).rep).toBe("debesh");
  });

  it("a saved config from before the plan takes the new rows once and keeps the reps' settings", () => {
    const old: AllocConfig = { ...previousAllocConfig(), planVersion: undefined, version: 7, enabled: true };
    old.reps.find((r) => r.key === "ravi")!.email = "ravi@x.com";
    old.reps.find((r) => r.key === "hemlata")!.status = "leave";
    const { cfg, changed } = migrateAllocConfig(old);
    expect(changed).toBe(true);
    expect(cfg.enabled).toBe(true);
    expect(cfg.version).toBe(8);
    expect(cfg.rows).toEqual(defaultAllocConfig().rows);
    expect(cfg.reps.find((r) => r.key === "ravi")!.email).toBe("ravi@x.com");
    expect(cfg.reps.find((r) => r.key === "hemlata")).toMatchObject({ status: "leave", dailyCap: 4.5 });
    expect(cfg.reps.map((r) => r.key)).toEqual(expect.arrayContaining(["debesh", "narpat", "amit", "nafis"]));
    expect(migrateAllocConfig(cfg).changed).toBe(false); // once only: later manager edits stay
  });
});
