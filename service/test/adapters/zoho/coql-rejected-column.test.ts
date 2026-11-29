/** A column Zoho rejects in COQL (e.g. hidden from the integration user's profile) is dropped and the read retried, once per column. */
import { describe, expect, it } from "vitest";
import { createZohoCrm } from "../../../src/adapters/zoho/crm.js";
import { env as zEnv, fakeClock, json, mapping, mockFetch, policy, silentLog } from "./helpers.js";

const invalid = (col: string) => json(400, { code: "INVALID_QUERY", details: { column_name: col }, message: "column given seems to be invalid", status: "error" });

describe("COQL rejected column", () => {
  it("drops a rejected Deal column, retries, and never selects it again", async () => {
    const f = mockFetch([[/coql/, (req) => {
      const q = (req.body as { select_query: string }).select_query;
      return q.includes("Amount") ? invalid("Amount") : json(200, { data: [{ id: "D1", Deal_Name: "X", Modified_Time: "2026-11-29T10:00:00+05:30" }], info: { more_records: false } });
    }]]);
    const crm = createZohoCrm({ env: zEnv, mapping, policy, sla: { timezone: "Asia/Kolkata" }, clock: fakeClock(), log: silentLog, fetch: f.fetch, sleep: async () => {} });
    const r = await crm.dealsModifiedAfter!("2026-11-29T00:00:00.000Z", null, 5);
    expect(r.items.map((d) => d.id)).toEqual(["D1"]);
    const before = f.calls.length;
    await crm.dealsModifiedAfter!("2026-11-29T00:00:00.000Z", null, 5);
    const later = f.calls.slice(before).map((c) => (c.body as { select_query: string }).select_query);
    expect(later).toHaveLength(1);
    expect(later[0]).not.toContain("Amount");
  });

  it("rethrows when the rejected column is in the WHERE clause", async () => {
    const f = mockFetch([[/coql/, () => invalid("Modified_Time")]]);
    const crm = createZohoCrm({ env: zEnv, mapping, policy, sla: { timezone: "Asia/Kolkata" }, clock: fakeClock(), log: silentLog, fetch: f.fetch, sleep: async () => {} });
    await expect(crm.dealsModifiedAfter!("2026-11-29T00:00:00.000Z", null, 5)).rejects.toThrow(/invalid/);
  });
});
