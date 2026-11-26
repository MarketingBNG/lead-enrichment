import { describe, expect, it } from "vitest";
import { EVENTS_QUEUE, FAST_QUEUE, eventPriority, queueFor } from "../../src/bus/pgboss-bus.js";

const ev = (data: unknown) => ({ data } as never);

describe("eventPriority", () => {
  it("puts backfill behind new and on-demand work", () => {
    expect(eventPriority(ev({ reason: "backfill" }))).toBe(0);
    expect(eventPriority(ev({ reason: "new" }))).toBeGreaterThan(0);
    expect(eventPriority(ev({ reason: "on_demand" }))).toBeGreaterThan(0);
    expect(eventPriority(ev(undefined))).toBeGreaterThan(0);
  });

  it("sends backfill to the main queue and everything else to the fast queue", () => {
    expect(queueFor(ev({ reason: "backfill" }))).toBe(EVENTS_QUEUE);
    expect(queueFor(ev({ reason: "new" }))).toBe(FAST_QUEUE);
    expect(queueFor(ev({ reason: "on_demand" }))).toBe(FAST_QUEUE);
    expect(queueFor(ev({}))).toBe(FAST_QUEUE);
  });
});
