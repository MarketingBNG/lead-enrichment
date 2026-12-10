import { describe, expect, it } from "vitest";
import { contactActivityAt, needsAction } from "../../src/core/needs-action.js";

const now = new Date("2026-11-20T10:00:00Z");
const d = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();

describe("needsAction", () => {
  it("Untouched: always listed, red from 1 day", () => {
    expect(needsAction({ status: "Untouched Lead", createdAt: d(0.2) }, now)).toMatchObject({ kind: "untouched", days: 0, urgent: false });
    expect(needsAction({ status: "Untouched Lead", createdAt: d(3) }, now)).toMatchObject({ kind: "untouched", days: 3, urgent: true });
  });
  it("Not Reachable: only after 2 days without contact", () => {
    expect(needsAction({ status: "Not Reachable", createdAt: d(30), lastActivityAt: d(1) }, now)).toBeNull();
    expect(needsAction({ status: "Not Reachable", createdAt: d(30), lastActivityAt: d(2) }, now)).toMatchObject({ kind: "cnr", days: 2 });
    expect(needsAction({ status: "Not Reachable", createdAt: d(5) }, now)).toMatchObject({ kind: "cnr", days: 5 });
  });
  it("Follow-up: only after 7 days without contact", () => {
    expect(needsAction({ status: "Follow-up", createdAt: d(30), lastActivityAt: d(6) }, now)).toBeNull();
    expect(needsAction({ status: "Follow-up", createdAt: d(30), lastActivityAt: d(9) }, now)).toMatchObject({ kind: "followup", days: 9 });
  });
  it("cold: Not Reachable / Follow-up with nothing on it (added, contact, call, task date) for 90 days; Untouched never", () => {
    expect(needsAction({ status: "Not Reachable", createdAt: d(300), lastActivityAt: d(91) }, now)).toMatchObject({ kind: "cnr", cold: true });
    expect(needsAction({ status: "Not Reachable", createdAt: d(300), lastActivityAt: d(89) }, now)?.cold).toBeUndefined();
    expect(needsAction({ status: "Not Reachable", createdAt: d(60) }, now)?.cold).toBeUndefined(); // added 60 days ago
    expect(needsAction({ status: "Not Reachable", createdAt: d(300), lastActivityAt: d(120), calledAt: d(10) }, now)?.cold).toBeUndefined();
    expect(needsAction({ status: "Follow-up", createdAt: d(300) }, now)).toMatchObject({ kind: "followup", cold: true });
    expect(needsAction({ status: "Follow-up", createdAt: d(300), followUpAt: "2026-07-01" }, now)).toMatchObject({ kind: "followup", cold: true });
    expect(needsAction({ status: "Follow-up", createdAt: d(300), followUpAt: "2026-11-01" }, now)?.cold).toBeUndefined();
    expect(needsAction({ status: "Untouched Lead", createdAt: d(500) }, now)?.cold).toBeUndefined();
    // No date at all: never cold (and never due).
    expect(needsAction({ status: "Not Reachable" }, now)).toBeNull();
  });
  it("other statuses never need action", () => {
    expect(needsAction({ status: "Dead Lead", createdAt: d(90) }, now)).toBeNull();
    expect(needsAction({ status: null, createdAt: d(90) }, now)).toBeNull();
  });
  it("no contact time yet: the wait starts at the last Zoho change, not at creation", () => {
    expect(needsAction({ status: "Not Reachable", createdAt: d(120), modifiedAt: d(1) }, now)).toBeNull();
    expect(needsAction({ status: "Not Reachable", createdAt: d(120), modifiedAt: d(5) }, now)).toMatchObject({ kind: "cnr", days: 5 });
    expect(needsAction({ status: "Follow-up", createdAt: d(120), modifiedAt: d(3), lastActivityAt: d(10) }, now)).toMatchObject({ kind: "followup", days: 10 });
  });
});

describe("contactActivityAt (Zoho's last activity as a contact time)", () => {
  const at = "2026-12-09T15:45:41.000Z";
  it("is dropped when it only marks a call being logged or edited (a missed call logged, an old call's result filled in)", () => {
    expect(contactActivityAt(at, at)).toBeUndefined();
    expect(contactActivityAt(at, "2026-12-09T15:44:50.000Z")).toBeUndefined(); // within 2 minutes
  });
  it("is kept when something else happened (email, note, edit) or no call changed", () => {
    expect(contactActivityAt(at, "2026-12-09T15:40:00.000Z")).toBe(at);
    expect(contactActivityAt(at, "2026-12-09T15:50:00.000Z")).toBe(at);
    expect(contactActivityAt(at, undefined)).toBe(at);
    expect(contactActivityAt(undefined, at)).toBeUndefined();
  });
  it("a Not Reachable lead whose only 'activity' was a missed call logged stays due", () => {
    const now = new Date("2026-12-10T06:00:00.000Z");
    const lead = { status: "Not Reachable", createdAt: "2026-11-01T00:00:00.000Z", modifiedAt: "2026-11-20T00:00:00.000Z" };
    expect(needsAction({ ...lead, lastActivityAt: at }, now)).toBeNull(); // before: the logged missed call reset the wait
    expect(needsAction({ ...lead, lastActivityAt: contactActivityAt(at, at) }, now)).toMatchObject({ kind: "cnr", days: 20 });
  });
});
