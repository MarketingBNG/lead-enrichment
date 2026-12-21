import { describe, expect, it } from "vitest";
import { makeTestDeps } from "../helpers/deps.js";
import { leadTrack, mergeCalls, firstOutreachCall } from "../../src/services/lead-tracker.js";
import type { CallLogEntry } from "../../src/ports/index.js";

describe("lead tracker: facts with sources, unknowns never guessed", () => {
  it("a lead with no calls, messages or quote shows unknown / not recorded, never done", async () => {
    const t = makeTestDeps();
    t.crm.addLead({ id: "L1", firstName: "Rohit", lastName: "Sharma", company: "Acme", ownerId: "rep_1" });
    const r = (await leadTrack(t.deps, "L1"))!;
    expect(r.name).toBe("Rohit Sharma");
    expect(r.quote).toBeNull();
    expect(r.emailAfterCall).toBeNull();
    const called = r.flow.find((s) => s.key === "called")!;
    expect(called.state).not.toBe("done");
    expect(r.flow.find((s) => s.key === "email")!.state).toBe("not_applicable");
    expect(r.unknowns.some((u) => u.startsWith("Quote"))).toBe(true);
    expect(r.unknowns.some((u) => u.startsWith("Class / tier"))).toBe(true);
  });

  it("a call then an email: email-after-call delay is measured from the first call", async () => {
    const t = makeTestDeps();
    t.crm.addLead({ id: "L2", firstName: "Rohit", lastName: "K", company: "Acme", ownerId: "rep_1" });
    const calls: CallLogEntry[] = [{ id: "c1", at: "2026-03-01T10:00:00.000Z", direction: "outbound", by: "Debesh", durationSec: 300, notes: "Interested in CFO service" }];
    (t.crm as unknown as { callLog: () => Promise<CallLogEntry[]> }).callLog = async () => calls;
    await t.crm.logActivity({ type: "email", channel: "email", timestamp: "2026-03-01T10:45:00.000Z", linked: { type: "lead", id: "L2" }, outcome: "sent" });
    await t.crm.logActivity({ type: "message", channel: "whatsapp", timestamp: "2026-03-02T09:00:00.000Z", linked: { type: "lead", id: "L2" }, outcome: "sent" });
    const r = (await leadTrack(t.deps, "L2"))!;
    expect(r.firstCall).toEqual({ at: "2026-03-01T10:00:00.000Z", by: "Debesh" });
    expect(r.emailAfterCall?.minutesAfterCall).toBe(45);
    expect(r.whatsapp?.count).toBe(1);
    expect(r.followUps?.count).toBe(2);
    expect(r.calls?.[0]?.notes).toBe("Interested in CFO service");
  });

  it("does not count the dialer's copy of a Zoho-logged call twice, and a missed inbound call is not a first call", () => {
    const merged = mergeCalls(
      [{ id: "z", at: "2026-03-01T10:00:00.000Z", direction: "outbound" }, { id: "m", at: "2026-03-01T09:00:00.000Z", direction: "missed" }],
      [{ id: "d", at: "2026-03-01T10:00:30.000Z", source: "dialer", rep: "debesh" }], (k) => k);
    expect(merged).toHaveLength(2);
    expect(firstOutreachCall(merged)?.at).toBe("2026-03-01T10:00:00.000Z");
  });
});
