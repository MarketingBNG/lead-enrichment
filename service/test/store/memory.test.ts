import { describe, expect, it } from "vitest";
import { createMemoryStores } from "../../src/store/memory/index.js";
import { fixedClock } from "../../src/util/clock.js";
import { randomIds, sequentialIds } from "../../src/util/ids.js";
import { storeContract } from "./contract.js";
import { leadMirrorContract } from "./lead-mirror-contract.js";

storeContract("memory", async (clock) => createMemoryStores(clock, sequentialIds()));
leadMirrorContract("memory", async (clock) => createMemoryStores(clock, sequentialIds()));

describe("util", () => {
  it("fixedClock advance/set", () => {
    const c = fixedClock("2026-01-01T00:00:00Z");
    c.advance(1500);
    expect(c.now().toISOString()).toBe("2026-01-01T00:00:01.500Z");
    c.set("2027-02-02T00:00:00.000Z");
    expect(c.now().toISOString()).toBe("2027-02-02T00:00:00.000Z");
    expect(() => fixedClock("nope")).toThrow();
  });
  it("ids", () => {
    const s = sequentialIds();
    expect([s.next("rev"), s.next("rev"), s.next("aud")]).toEqual(["rev_1", "rev_2", "aud_1"]);
    expect(randomIds().next("x")).toMatch(/^x_[0-9a-f-]{36}$/);
  });
});
