/** A missed call is a call from the lead that nobody answered: it is not a call made to the lead (timers, "called", last contact). */
import { describe, expect, it } from "vitest";
import { createZohoCrm } from "../../../src/adapters/zoho/crm.js";
import { env as zEnv, fakeClock, json, mapping, mockFetch, policy, silentLog } from "./helpers.js";

const lead = (id: string) => ({ id, name: "x" });
const rows = [
  { What_Id: lead("101"), Call_Start_Time: "2026-11-01T10:00:00+05:30", Call_Type: "Missed", Owner: { id: "u1" } },
  { What_Id: lead("101"), Call_Start_Time: "2026-11-02T10:00:00+05:30", Call_Type: "Outbound", Owner: { id: "u2" } },
  { What_Id: lead("101"), Call_Start_Time: "2026-11-03T10:00:00+05:30", Call_Type: "Missed", Owner: { id: "u3" } },
  { What_Id: lead("102"), Call_Start_Time: "2026-11-04T10:00:00+05:30", Call_Type: "Missed", Owner: { id: "u1" } },
  { What_Id: lead("103"), Call_Start_Time: "2026-11-04T11:00:00+05:30", Call_Type: "Inbound", Owner: { id: "u1" } },
];

function crmWith(data: unknown[], related: { calls?: unknown[] } = {}) {
  const f = mockFetch([
    [/coql/, () => json(200, { data, info: { more_records: false } })],
    [/\/Leads\/101\/Calls/, () => json(200, { data: related.calls ?? [] })],
    [/\/Leads\/101\/Tasks/, () => json(204)],
  ]);
  const crm = createZohoCrm({ env: zEnv, mapping, policy, sla: { timezone: "Asia/Kolkata" }, clock: fakeClock(), log: silentLog, fetch: f.fetch, sleep: async () => {} });
  return { crm, f };
}

describe("missed calls in Zoho", () => {
  it("callSummary counts calls made (and answered inbound ones), and keeps missed ones apart", async () => {
    const { crm, f } = crmWith(rows);
    const s = await crm.callSummary!(["101", "102", "103"]);
    expect((f.calls.at(-1)!.body as { select_query: string }).select_query).toContain("Call_Type");
    expect(s["101"]).toEqual({ count: 1, first: "2026-11-02T04:30:00.000Z", last: "2026-11-02T04:30:00.000Z", lastBy: "u2", missed: { count: 2, last: "2026-11-03T04:30:00.000Z" } });
    // Only a missed call: never called, so timers keep running and the lead stays untouched.
    expect(s["102"]).toEqual({ count: 0, first: null, last: null, missed: { count: 1, last: "2026-11-04T04:30:00.000Z" } });
    expect(s["103"]).toMatchObject({ count: 1, last: "2026-11-04T05:30:00.000Z" });
    expect(s["103"]!.missed).toBeUndefined();
  });

  it("callSummary keeps the newest time any call on the lead was logged or edited (Zoho moves Last_Activity_Time then)", async () => {
    const { crm, f } = crmWith([
      { ...rows[0], Modified_Time: "2026-12-09T21:15:41+05:30" }, // a missed call logged tonight
      { ...rows[1], Modified_Time: "2026-12-10T01:52:36+05:30" }, // an old call's result filled in later
      { What_Id: lead("101"), Call_Start_Time: "2099-01-01T10:00:00+05:30", Call_Type: "Outbound", Modified_Time: "2026-12-08T10:00:00+05:30" }, // scheduled
      { ...rows[4] },
    ]);
    const s = await crm.callSummary!(["101", "103"]);
    expect((f.calls.at(-1)!.body as { select_query: string }).select_query).toContain("Modified_Time");
    expect(s["101"]).toMatchObject({ count: 1, changedAt: "2026-12-09T20:22:36.000Z", missed: { count: 1 } });
    expect(s["103"]!.changedAt).toBeUndefined();
  });

  it("callTimesForLeads leaves missed calls out (last contact, follow-up due)", async () => {
    const { crm } = crmWith(rows);
    const t = await crm.callTimesForLeads!(["101", "102", "103"]);
    expect(t).toEqual({ 101: ["2026-11-02T10:00:00+05:30"], 103: ["2026-11-04T11:00:00+05:30"] });
  });

  it("recentActivities marks a missed call as missed, so a brief or outreach draft does not read it as a conversation", async () => {
    const { crm } = crmWith([], { calls: [
      { id: "c1", Subject: "Missed call from Asha", Call_Start_Time: "2026-11-03T10:00:00+05:30", Call_Type: "Missed" },
      { id: "c2", Subject: "Outbound call", Call_Start_Time: "2026-11-02T10:00:00+05:30", Call_Type: "Outbound" },
    ] });
    const acts = await crm.recentActivities({ type: "lead", id: "101" }, 5);
    expect(acts.map((a) => [a.id, a.outcome])).toEqual([["c1", "missed"], ["c2", undefined]]);
  });
});

describe("callLog (the lead page's call list)", () => {
  it("reads one record's calls that already happened, newest first, with who, how long, result, notes and recording", async () => {
    const f = mockFetch([
      [/coql/, () => json(200, { data: [
        { id: "9", Subject: "Outbound call by Madhu", Call_Type: "Outbound", Call_Start_Time: "2026-11-04T16:00:00+05:30", Call_Duration_in_seconds: 281, Owner: { id: "u1", name: "Chavan" },
          Call_Result: "Interested", Description: "Outcome: Interested\n\nWants a quote.", Voice_Recording__s: "https://calls.example.com/9" },
        { id: "8", Call_Type: "Missed", Call_Start_Time: "2026-11-03T10:00:00+05:30", Call_Duration_in_seconds: 0, Owner: { id: "u9", name: "Other" }, Voice_Recording__s: "javascript:alert(1)" },
      ], info: { more_records: false } })],
      [/\/users/, () => json(200, { users: [{ id: "u1", full_name: "Madhu Chavan", email: "m@x.com", status: "active", profile: { name: "Standard" } }], info: { more_records: false } })],
    ]);
    const crm = createZohoCrm({ env: zEnv, mapping, policy, sla: { timezone: "Asia/Kolkata" }, clock: fakeClock(), log: silentLog, fetch: f.fetch, sleep: async () => {} });
    const calls = await crm.callLog!({ type: "lead", id: "101" }, 500);
    const q = (f.calls.find((c) => /coql/.test(c.url))!.body as { select_query: string }).select_query;
    expect(q).toContain("What_Id = '101'");
    expect(q).toContain("Call_Start_Time <= ");
    expect(q).toContain("order by Call_Start_Time desc limit 0, 100");
    expect(calls).toEqual([
      { id: "9", at: "2026-11-04T10:30:00.000Z", direction: "outbound", durationSec: 281, by: "Madhu Chavan", result: "Interested", notes: "Outcome: Interested\n\nWants a quote.", recordingUrl: "https://calls.example.com/9", subject: "Outbound call by Madhu" },
      { id: "8", at: "2026-11-03T04:30:00.000Z", direction: "missed", durationSec: 0, by: "Other" },
    ]);
    expect(await crm.callLog!({ type: "lead", id: "local_1" }, 5)).toEqual([]);
  });
});
