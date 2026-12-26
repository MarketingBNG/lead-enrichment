/** Zoho keeps booked calls in the same list as calls made: Scheduled, then Overdue when nobody made them. None of these is a call. */
import { describe, expect, it } from "vitest";
import { createZohoCrm } from "../../../src/adapters/zoho/crm.js";
import { env as zEnv, fakeClock, json, mapping, mockFetch, policy, silentLog } from "./helpers.js";

const who = (id: string) => ({ id, name: "x" });
const row = (id: string, at: string, status: string | null, extra: object = {}) =>
  ({ id: `c${at}`, What_Id: who(id), Call_Start_Time: at, Call_Type: "Outbound", Outgoing_Call_Status: status, Created_Time: "2025-01-01T10:00:00+05:30", Owner: { id: "u1" }, ...extra });
const PAST = "2025-02-01T10:00:00+05:30", PAST2 = "2025-02-05T10:00:00+05:30", FUTURE = "2099-01-01T10:00:00+05:30";

function crmWith(data: unknown[]) {
  const f = mockFetch([
    [/coql/, () => json(200, { data, info: { more_records: false } })],
    [/\/Leads\/101\/Calls/, () => json(200, { data })],
    [/\/Leads\/101\/Tasks/, () => json(204)],
    [/\/users/, () => json(200, { users: [], info: { more_records: false } })],
  ]);
  return createZohoCrm({ env: zEnv, mapping, policy, sla: { timezone: "Asia/Kolkata" }, clock: fakeClock(), log: silentLog, fetch: f.fetch, sleep: async () => {} });
}

describe("booked calls in Zoho", () => {
  it("callSummary counts only calls made; booked ones are kept apart and cancelled ones ignored", async () => {
    const s = await crmWith([
      row("101", PAST, "Completed"), row("101", PAST2, "Overdue"), row("101", FUTURE, "Scheduled"),
      row("102", PAST2, "Overdue"), row("103", PAST2, "Cancelled"), row("103", FUTURE, "Cancelled"),
      row("104", PAST, "Overdue"), row("104", PAST2, "Completed"),
      row("105", PAST, null, { Call_Type: "Inbound" }),
    ]).callSummary!(["101", "102", "103", "104", "105"]);
    const iso = (x: string) => new Date(x).toISOString(), madeAt = iso("2025-01-01T10:00:00+05:30");
    expect(s["101"]).toEqual({ count: 1, first: iso(PAST), last: iso(PAST), lastBy: "u1", booked: [{ at: iso(PAST2), madeAt }, { at: iso(FUTURE), madeAt }] });
    expect(s["102"]).toEqual({ count: 0, first: null, last: null, booked: [{ at: iso(PAST2), madeAt }] }); // never called
    expect(s["103"]).toBeUndefined();
    expect(s["104"]).toEqual({ count: 1, first: iso(PAST2), last: iso(PAST2), lastBy: "u1" }); // called since: nothing left open
    expect(s["105"]).toMatchObject({ count: 1 });
  });
  it("call times, the call list and activities leave out calls nobody made", async () => {
    const data = [row("101", PAST, "Completed"), row("101", PAST2, "Overdue"), row("101", "2025-02-06T10:00:00+05:30", "Cancelled"), row("101", FUTURE, "Scheduled")];
    expect(await crmWith(data).callTimesForLeads!(["101"])).toEqual({ 101: [PAST, FUTURE] }); // one still to come stays: nothing is overdue
    expect((await crmWith(data).callLog!({ type: "lead", id: "101" }, 50)).map((c) => c.id)).toEqual([`c${PAST}`]);
    expect((await crmWith(data).recentActivities({ type: "lead", id: "101" }, 50)).map((c) => c.id)).toEqual([`c${PAST}`]);
  });
});
