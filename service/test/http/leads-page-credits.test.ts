/** The Leads page refreshes itself all day: it must not ask the CRM for call times it already has (24 Dec 2026: ~450 Zoho credits a minute). */
import { expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import type { HttpServices } from "../../src/http/types.js";

it("asks about a lead's calls only when they changed", async () => {
  const t = setupEnrichment({}); const store = t.deps.stores.leadMirror!, asked: string[][] = [];
  const S = (count: number, changedAt?: string) => ({ count, first: count ? "2026-02-01T05:00:00.000Z" : null, last: count ? "2026-02-01T05:00:00.000Z" : null, ...(changedAt ? { changedAt } : {}) });
  const lead = (id: string, zohoCalls?: object) => { const l = { id, lastName: id, company: id, ownerId: "rep_1", rawStatus: "Follow-up", createdAt: "2026-01-01T00:00:00.000Z", modifiedAt: "2026-02-01T00:00:00.000Z", ...(zohoCalls ? { zohoCalls, followUpAt: null } : {}) }; t.crm.addLead(l as never); return l; };
  const never = lead("NEVER", S(0)), called = lead("CALLED", S(1, "2026-02-01T05:00:00.000Z"));
  const put = (ls: object[]) => store.upsertMany(ls as never, t.deps.clock.now().toISOString());
  const { leadMirrorSync } = await import("../../src/services/lead-mirror.js"); await leadMirrorSync(t.deps); await put([never, called]);
  const times: Record<string, string[]> = { CALLED: ["2026-02-01T05:00:00.000Z"] };
  t.crm.callTimesForLeads = async (ids) => { asked.push(ids); return Object.fromEntries(ids.filter((i) => times[i]).map((i) => [i, times[i]!])); };
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } }); const cookies = { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  const page = async () => { const x = await app.inject({ method: "GET", url: "/api/leads?limit=50", cookies }); expect(x.statusCode).toBe(200); return Object.fromEntries((x.json().items as Array<{ id: string; followUp: { calls: number } }>).map((i) => [i.id, i.followUp.calls])); };
  for (let i = 0; i < 20; i++) expect(await page()).toEqual({ NEVER: 0, CALLED: 1 });
  expect(asked).toEqual([["CALLED"]]);
  times.CALLED!.push("2026-02-02T05:00:00.000Z"); await put([{ ...called, zohoCalls: S(2, "2026-02-02T05:00:00.000Z") }]); // a new call is logged
  expect(await page()).toEqual({ NEVER: 0, CALLED: 2 }); await page(); expect(asked.length).toBe(2);
});
