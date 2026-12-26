/** A call booked in the CRM is a plan, never a call made: the lead waits for it, is due on its day, and is late when nobody called. */
import { describe, expect, it } from "vitest";
import { bookedState, keepBooked, neverReallyCalled, ownCalls } from "../../src/core/booked-call.js";
import { needsAction } from "../../src/core/needs-action.js";
import { followUpIsDue } from "../../src/services/sales-report.js";

const now = new Date("2026-03-10T06:00:00Z"); // 11:30 IST
const b = (at: string, madeAt: string | null = "2026-03-01T06:00:00.000Z") => ({ at, madeAt });
const st = (list: ReturnType<typeof b>[], last: string | null = null, at = now) => bookedState(list, last, at)?.state ?? null;

describe("bookedState", () => {
  it("later, due today (India day), missed an hour after its time", () => {
    expect(st([b("2026-03-11T04:30:00.000Z")])).toBe("later");
    expect(st([b("2026-03-10T10:30:00.000Z")])).toBe("due");
    expect(st([b("2026-03-10T18:29:00.000Z")])).toBe("due"); // 23:59 IST
    expect(st([b("2026-03-10T18:31:00.000Z")])).toBe("later"); // 00:01 IST tomorrow
    expect(st([b("2026-03-10T05:30:00.000Z")])).toBe("due"); // half an hour ago: still time
    expect(st([b("2026-03-10T05:00:00.000Z")])).toBe("missed");
    expect(st([])).toBeNull();
    expect(bookedState(undefined, null, now)).toBeNull();
    expect(st([b("not a date")])).toBeNull();
  });
  it("a real call at or after the time, or just before it, is that call", () => {
    const at = "2026-03-09T10:30:00.000Z";
    expect(st([b(at)], "2026-03-09T10:31:00.000Z")).toBeNull();
    expect(st([b(at)], "2026-03-09T09:45:00.000Z")).toBeNull();
    expect(st([b(at)], "2026-03-09T08:00:00.000Z")).toBe("missed"); // hours before
    // The call that ended in "call me in half an hour" is not the booked one.
    expect(st([b(at, "2026-03-09T10:05:00.000Z")], "2026-03-09T10:00:00.000Z")).toBe("missed");
    // Booked an hour ahead, redialled seconds later: not the booked call. Shortly before its time: it is.
    expect(st([b(at, "2026-03-09T09:31:00.000Z")], "2026-03-09T09:31:11.000Z")).toBe("missed");
    expect(st([b(at, "2026-03-09T09:31:00.000Z")], "2026-03-09T10:20:00.000Z")).toBeNull();
    // Written down after the call itself: the call at that time counts.
    expect(st([b(at, "2026-03-09T12:00:00.000Z")], at)).toBeNull();
    // A call days before leaves the plan standing.
    expect(st([b("2026-03-12T10:30:00.000Z")], "2026-03-10T05:00:00.000Z")).toBe("later");
  });
  it("missed, then booked again: the newer plan stands; an older later plan does not hide a missed call", () => {
    const missed = b("2026-03-08T10:30:00.000Z", "2026-03-05T06:00:00.000Z");
    expect(st([missed, b("2026-03-15T10:30:00.000Z", "2026-03-09T06:00:00.000Z")])).toBe("later");
    expect(st([missed, b("2026-03-15T10:30:00.000Z", "2026-03-02T06:00:00.000Z")])).toBe("missed");
  });
  it("keeps the coming calls and only the newest one nobody made", () => {
    const list = [b("2026-02-01T10:00:00.000Z"), b("2026-03-05T10:00:00.000Z"), b("2026-03-20T10:00:00.000Z"), b("2026-03-12T10:00:00.000Z")];
    expect(keepBooked(list, null, now.getTime()).map((x) => x.at)).toEqual(["2026-03-05T10:00:00.000Z", "2026-03-12T10:00:00.000Z", "2026-03-20T10:00:00.000Z"]);
    expect(keepBooked(list, "2026-03-06T10:00:00.000Z", now.getTime()).map((x) => x.at)).toEqual(["2026-03-12T10:00:00.000Z", "2026-03-20T10:00:00.000Z"]);
  });
  it("entries copied from the CRM are left out once its own list is read", () => {
    const calls = [{ id: "1", source: "zoho" }, { id: "2", source: "dialer" }];
    expect(ownCalls(calls, true).map((c) => c.id)).toEqual(["2"]);
    expect(ownCalls(calls, false).length).toBe(2);
    expect(ownCalls(undefined, true)).toEqual([]);
  });
});

it("neverReallyCalled: only when every stored call came from the CRM's list and that list shows none since", () => {
  const at = "2026-03-05T10:00:00.000Z", a = { firstCallAt: at, calls: [{ source: "zoho" }] };
  expect(neverReallyCalled(a, { zohoCalls: { last: null } })).toBe(true);
  expect(neverReallyCalled(a, { zohoCalls: { last: "2026-03-01T10:00:00.000Z" } })).toBe(true);
  expect(neverReallyCalled(a, { zohoCalls: { last: at } })).toBe(false);
  expect(neverReallyCalled(a, { zohoCalls: { last: null }, converted: true })).toBe(false);
  expect(neverReallyCalled(a, {})).toBe(false);
  expect(neverReallyCalled({ firstCallAt: at, calls: [{ source: "zoho" }, { source: "dialer" }] }, { zohoCalls: { last: null } })).toBe(false);
});

describe("Needs action with a booked call", () => {
  const base = { createdAt: "2026-02-20T00:00:00Z", modifiedAt: "2026-03-01T00:00:00Z", lastActivityAt: "2026-03-01T00:00:00Z", calledAt: "2026-03-01T00:00:00Z" };
  const later = [b("2026-03-20T10:30:00.000Z")], due = [b("2026-03-10T10:30:00.000Z")], missed = [b("2026-03-08T10:30:00.000Z")];
  it("waits until the day, whatever the open task says", () => {
    for (const status of ["Follow-up", "Not Reachable", "Untouched Lead", "Semi-Qualified Lead"]) {
      expect(needsAction({ ...base, status, followUpAt: "2026-03-02", bookedCalls: later }, now)).toBeNull();
    }
    expect(needsAction({ ...base, status: "Follow-up", followUpAt: "2026-03-02" }, now)?.kind).toBe("followup"); // as before without one
  });
  it("is due on the day and red when nobody called, semi-qualified leads too", () => {
    for (const status of ["Follow-up", "Not Reachable", "Semi-Qualified Lead"]) {
      expect(needsAction({ ...base, status, bookedCalls: due }, now)).toMatchObject({ kind: "booked_call", days: 0, urgent: false, booked: { state: "due" } });
      expect(needsAction({ ...base, status, bookedCalls: missed }, now)).toMatchObject({ kind: "booked_call", days: 1, urgent: true, sinceAt: missed[0]!.at, booked: { state: "missed" } });
    }
    expect(needsAction({ ...base, status: "Semi-Qualified Lead" }, now)).toBeNull();
  });
  it("never on a closed lead; an old missed one with nothing since is cold", () => {
    for (const status of ["Dead Lead", "Lead Lost", "Looking For Job"]) expect(needsAction({ ...base, status, bookedCalls: missed }, now)).toBeNull();
    const old = { createdAt: "2025-06-01T00:00:00Z", modifiedAt: "2025-07-01T00:00:00Z", lastActivityAt: "2025-07-01T00:00:00Z", calledAt: null, status: "Follow-up", bookedCalls: [b("2025-08-01T10:00:00.000Z", "2025-07-01T00:00:00.000Z")] };
    expect(needsAction(old, now)).toMatchObject({ kind: "booked_call", cold: true });
  });
  it("an Untouched lead is never cold", () => {
    const old = { createdAt: "2025-06-01T00:00:00Z", modifiedAt: "2025-07-01T00:00:00Z", lastActivityAt: "2025-07-01T00:00:00Z", status: "Untouched Lead", bookedCalls: [b("2025-08-01T10:00:00.000Z", null)] };
    expect(needsAction(old, now)).toMatchObject({ kind: "booked_call", urgent: true });
    expect(needsAction(old, now)?.cold).toBeUndefined();
  });
  it("called since: back to the usual rules", () => {
    expect(needsAction({ ...base, status: "Follow-up", lastActivityAt: "2026-03-09T00:00:00Z", calledAt: "2026-03-09T00:00:00Z", bookedCalls: missed }, now)).toBeNull();
  });
  it("the manager's follow-ups due count uses the same rule", () => {
    const l = { ...base, followUpAt: "2026-03-02" };
    expect(followUpIsDue({ ...l, zohoCalls: { booked: later } }, now.getTime())).toBe(false);
    expect(followUpIsDue({ ...l, followUpAt: null, zohoCalls: { booked: missed } }, now.getTime())).toBe(true);
  });
});
