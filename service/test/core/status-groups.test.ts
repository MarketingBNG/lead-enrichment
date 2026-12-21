import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { loadAppConfig } from "../../src/config/load.js";
import { actionStatuses } from "../../src/core/needs-action.js";
import { DEFAULT_STATUS_GROUPS, rawStatusesFor, setStatusGroups, statusGroup } from "../../src/core/status-groups.js";

// Every Lead_Status word in the live Zoho org (COQL count, 21 Dec 2026), plus words the code has checked for in the past.
const REAL = ["Untouched Lead", "Not Reachable", "Follow-up", "Dead Lead", "Lead Lost", "Semi-Qualified Lead", "Looking For Job",
  "Qualified", "Contacted", "Updated Prospectives", "Junk Lead", "Lost Lead", "New / Enriched"];

afterEach(() => setStatusGroups(undefined));

describe("status groups (N2)", () => {
  it("give exactly the answers the old word checks gave, for every real word", () => {
    loadAppConfig(join(__dirname, "../../../config"));
    for (const w of REAL) {
      const g = statusGroup(w);
      expect(g === "untouched", w).toBe(w === "Untouched Lead");
      expect(g === "unreachable", w).toBe(w === "Not Reachable");
      expect(g === "followup", w).toBe(w === "Follow-up");
      expect(g === "dead", w).toBe(w === "Dead Lead");
      expect(g === "lost", w).toBe(w === "Lead Lost");
    }
    expect(actionStatuses()).toEqual(["Untouched Lead", "Not Reachable", "Follow-up"]);
  });

  it("the mapping file's groups match the defaults", () => {
    const cfg = loadAppConfig(join(__dirname, "../../../config"));
    expect(cfg.zoho.leadStatusGroups).toEqual(DEFAULT_STATUS_GROUPS);
  });

  it("blank is null, an unknown word is other, never dropped", () => {
    expect(statusGroup(null)).toBeNull();
    expect(statusGroup("")).toBeNull();
    expect(statusGroup("Something New")).toBe("other");
    expect(statusGroup("untouched lead")).toBe("other"); // exact match only
    expect(rawStatusesFor("other")).toEqual([]);
  });

  it("another CRM's words can be mapped, and a word in two groups is refused", () => {
    setStatusGroups({ untouched: ["New"], unreachable: ["Attempted to Contact"] });
    expect(statusGroup("New")).toBe("untouched");
    expect(statusGroup("Untouched Lead")).toBe("other");
    expect(statusGroup("Attempted to Contact")).toBe("unreachable");
    expect(rawStatusesFor("followup")).toEqual(["Follow-up"]);
    expect(() => setStatusGroups({ untouched: ["X"], dead: ["X"] })).toThrow(/two groups/);
  });
});
