import { describe, expect, it } from "vitest";
import { isExcluded } from "../../src/enrichment/orchestrator.js";
import { loadAppConfig } from "../../src/config/load.js";

const config = loadAppConfig("../config");
const deps = { config };
const lead = (rawStatus?: string) => ({ id: "1", rawStatus } as never);

describe("includedStatuses", () => {
  it("only Untouched, Not Reachable (CNR), Follow-up and Dead leads, plus leads with no status", () => {
    expect(isExcluded(deps, lead("Untouched Lead"))).toBe(false);
    expect(isExcluded(deps, lead("Not Reachable"))).toBe(false);
    expect(isExcluded(deps, lead("Follow-up"))).toBe(false); // in Needs action: researched since 4 Dec 2026
    expect(isExcluded(deps, lead("Dead Lead"))).toBe(false);
    expect(isExcluded(deps, lead(undefined))).toBe(false);
    expect(isExcluded(deps, lead("Semi-Qualified Lead"))).toBe(true);
    expect(isExcluded(deps, lead("Lead Lost"))).toBe(true);
  });
  it("empty list falls back to excludedStatuses", () => {
    const d = { config: { ...config, enrichment: { ...config.enrichment, includedStatuses: [] } } };
    expect(isExcluded(d, lead("Follow-up"))).toBe(false);
    expect(isExcluded(d, lead("Dead Lead"))).toBe(true);
  });
});
