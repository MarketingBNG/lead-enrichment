/** GET /api/leads/:id/calls: the calls logged on a lead in the CRM (read live, kept 2 minutes), only for someone who may see the lead. */
import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import type { HttpServices } from "../../src/http/types.js";
import type { CallLogEntry, RecordRef } from "../../src/ports/index.js";

function setup() {
  const t = setupEnrichment({});
  t.crm.addLead({ id: "R1", lastName: "One", company: "A", ownerId: "rep_1" });
  t.crm.addLead({ id: "R2", lastName: "Two", company: "B", ownerId: "rep_2" });
  const reads: string[] = [];
  let fail = false;
  const calls: CallLogEntry[] = [
    { id: "c2", at: "2026-12-09T10:00:00.000Z", direction: "outbound", durationSec: 281, by: "Madhu Chavan", result: "Interested", notes: "Outcome: Interested\n\nWants a quote.", recordingUrl: "https://calls.example.com/c2" },
    { id: "c1", at: "2026-12-08T10:00:00.000Z", direction: "missed" },
  ];
  (t.deps.crm as unknown as Record<string, unknown>).callLog = async (linked: RecordRef) => {
    reads.push(linked.id);
    if (fail) throw new Error("Zoho is down");
    return linked.id === "R1" ? calls : [];
  };
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login, reads, calls, failNext: () => { fail = true; } };
}

describe("GET /api/leads/:id/calls", () => {
  it("lists the lead's calls for its owner, and reads the CRM once in 2 minutes", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    const r = await t.app.inject({ method: "GET", url: "/api/leads/R1/calls", cookies: rep });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ calls: t.calls, error: null });
    await t.app.inject({ method: "GET", url: "/api/leads/R1/calls", cookies: rep });
    expect(t.reads).toEqual(["R1"]);
  });

  it("refuses another rep's lead and never reads the CRM for it", async () => {
    const t = setup();
    const r = await t.app.inject({ method: "GET", url: "/api/leads/R2/calls", cookies: await t.login("rep_1") });
    expect(r.statusCode).toBe(403);
    expect(t.reads).toEqual([]);
  });

  it("a CRM failure is a null list with the reason, not a failed page", async () => {
    const t = setup();
    t.failNext();
    const r = await t.app.inject({ method: "GET", url: "/api/leads/R1/calls", cookies: await t.login("rep_1") });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ calls: null, error: "Zoho is down" });
  });
});
