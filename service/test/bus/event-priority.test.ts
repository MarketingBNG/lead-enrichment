import { describe, expect, it } from "vitest";
import { eventPriority } from "../../src/bus/pgboss-bus.js";

const ev = (data: unknown) => ({ data } as never);

describe("eventPriority", () => {
  it("puts backfill behind new and on-demand work", () => {
    expect(eventPriority(ev({ reason: "backfill" }))).toBe(0);
    expect(eventPriority(ev({ reason: "new" }))).toBeGreaterThan(0);
    expect(eventPriority(ev({ reason: "on_demand" }))).toBeGreaterThan(0);
    expect(eventPriority(ev(undefined))).toBeGreaterThan(0);
  });
});
