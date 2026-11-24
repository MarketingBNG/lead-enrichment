/** The lead mirror reads Zoho by Modified_Time: still a COQL read (POST /coql), never a write. */
import { describe, expect, it } from "vitest";
import { createZohoCrm } from "../../../src/adapters/zoho/crm.js";
import { env as zEnv, fakeClock, json, mapping, mockFetch, policy, silentLog } from "./helpers.js";

describe("listLeads modifiedAfter / modified_asc (lead mirror sync)", () => {
  it("filters on Modified_Time and orders by it, as a read-only COQL query", async () => {
    const f = mockFetch([[/coql/, () => json(200, { data: [], info: { more_records: false } })]]);
    const crm = createZohoCrm({ env: zEnv, mapping, policy, sla: { timezone: "Asia/Kolkata" }, clock: fakeClock(), log: silentLog, fetch: f.fetch, sleep: async () => {} });
    await crm.listLeads({ modifiedAfter: "2026-03-01T10:00:00.000Z", order: "modified_asc", limit: 200, cursor: "400" });
    const call = f.calls.at(-1)!;
    expect(call.method).toBe("POST");
    const q = (call.body as { select_query: string }).select_query;
    expect(q).toContain("Modified_Time > '2026-03-01T10:00:00+00:00'");
    expect(q).toContain("order by Modified_Time asc limit 400, 200");
    expect(q).not.toContain("Created_Time desc");
  });
});
