/** The allocation rules before the revised plan (Dec 2026). Tests of timers, re-open and tier moves use them; the plan has its own tests. */
import { ALLOC_PLAN_VERSION, type AllocConfig, type Rep } from "../../src/core/allocation.js";

const R = (key: string, name: string): Rep => ({ key, name, status: "active", limits: { A: 15, B: 25, C: 40 } });
/** Defaults from the brief (CFO3 conversion report, Aug–Oct 2026). Editable from Ops; stored in Sales OS. */
export function previousAllocConfig(): AllocConfig {
  return {
    version: 1, planVersion: ALLOC_PLAN_VERSION, enabled: false, cursor: {}, workHours: { days: [1, 2, 3, 4, 5, 6], startHour: 10, endHour: 19 }, // Mon-Sat 10:00-19:00 IST // off until a manager fills in emails and switches it on
    reps: [R("sadhana", "Sadhana"), R("nafis", "Nafis Sir"), R("ravi", "Ravi"), R("prateek", "Prateek"), R("hardik", "Hardik"),
      R("kansingh", "KanSingh"), R("hemlata", "Hemlata"), R("madhu", "Madhu"), R("nikhil", "Nikhil")],
    rows: [
      { id: "a_direct", label: "Tier A direct enquiry / big deal", tiers: ["A"], types: ["direct"], reps: ["sadhana", "nafis", "prateek", "ravi"], firstCallMin: 5, reassignMin: 30 },
      { id: "ab_canada", label: "Canada", tiers: ["A", "B"], types: ["canada"], reps: ["ravi", "hardik"], firstCallMin: 5, reassignMin: 30 },
      { id: "ab_ustax", label: "US tax (ITIN, 5472, FBAR, 1120)", tiers: ["A", "B"], types: ["us_tax"], reps: ["ravi", "kansingh"], firstCallMin: 5, reassignMin: 30 },
      { id: "a_form", label: "Tier A form lead", tiers: ["A"], types: ["form", "meta", "linkedin", "website", "other"], reps: ["prateek", "madhu", "ravi", "kansingh"], firstCallMin: 5, reassignMin: 30 },
      { id: "b_meta", label: "Tier B Meta", tiers: ["B"], types: ["meta"], reps: ["ravi", "prateek", "madhu", "kansingh"], firstCallMin: 15, reassignMin: 45 },
      { id: "b_linkedin", label: "Tier B LinkedIn", tiers: ["B"], types: ["linkedin"], reps: ["madhu", "prateek", "hemlata"], firstCallMin: 15, reassignMin: 45 },
      { id: "b_website", label: "Tier B website / landing page", tiers: ["B"], types: ["website", "form", "direct", "other"], reps: ["sadhana", "madhu"], firstCallMin: 15, reassignMin: 45 },
      { id: "c_all", label: "Tier C", tiers: ["C"], types: ["direct", "form", "canada", "us_tax", "meta", "linkedin", "website", "other"], reps: ["hemlata", "hardik", "nikhil"], firstCallMin: 0, reassignMin: 0, roundRobin: true },
    ],
  };
}

