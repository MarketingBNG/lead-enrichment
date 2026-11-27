import { describe, it, expect } from "vitest";
import { latestIso, lastHumanActivity } from "../../src/core/stale.js";
import { mergeContactTimes } from "../../src/jobs/index.js";

describe("last contact", () => {
  it("latestIso picks the newest valid time and ignores junk", () => {
    expect(latestIso("2026-11-01T00:00:00Z", undefined, "nope", "2026-11-05T00:00:00Z")).toBe("2026-11-05T00:00:00.000Z");
    expect(latestIso(undefined, null)).toBeNull();
  });
  it("Zoho Last_Activity_Time counts as human activity (stale detection)", () => {
    const t = lastHumanActivity({ lastActivityAt: "2026-11-20T00:00:00Z", enrichedAt: "2026-10-01T00:00:00Z", modifiedAt: "2026-11-26T00:00:00Z" });
    expect(t).toBe(Date.parse("2026-11-20T00:00:00Z"));
  });
  it("mergeContactTimes ignores scheduled (future) times", () => {
    const now = Date.parse("2026-11-10T00:00:00Z");
    expect(mergeContactTimes("2026-11-01T00:00:00Z", now, ["2026-11-05T00:00:00Z", "2026-11-20T00:00:00Z"], [])).toBe("2026-11-05T00:00:00.000Z");
    expect(mergeContactTimes(undefined, now, [], ["2026-11-20T00:00:00Z"])).toBeNull();
  });
});
