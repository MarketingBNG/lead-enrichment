/** Lead tracker routes: managers only, overview per salesperson, one lead's flow. Read-only. */
import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { leadMirrorSync } from "../../src/services/lead-mirror.js";

describe("GET /api/lead-tracker", () => {
  it("managers see leads per salesperson; salespeople are refused; nothing is written to the CRM", async () => {
    const t = setupEnrichment({ now: "2026-03-10T10:00:00.000Z", config: { enrichment: { leadMirror: {} } } });
    t.crm.addLead({ id: "R1", firstName: "Rohit", lastName: "Verma", company: "Acme", ownerId: "rep_1", status: "Untouched Lead", createdAt: "2026-03-05T10:00:00.000Z", modifiedAt: "2026-03-05T10:00:00.000Z" } as never);
    await leadMirrorSync(t.deps);
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const login = async (userId: string) => {
      const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
      return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    };
    const writesBefore = t.crm.calls.filter((c) => /^(update|create|convert|add|log|send|complete|transition|write)/.test(c.method)).length;

    const rep = await app.inject({ method: "GET", url: "/api/lead-tracker", cookies: await login("rep_1") });
    expect(rep.statusCode).toBe(403);

    const mgr = await login("mgr_1");
    const o = await app.inject({ method: "GET", url: "/api/lead-tracker?days=30", cookies: mgr });
    expect(o.statusCode).toBe(200);
    const body = o.json();
    expect(body.available).toBe(true);
    const row = body.leads.find((l: { id: string }) => l.id === "R1");
    expect(row).toMatchObject({ name: "Rohit Verma", called: false, quote: null, emails: 0, whatsapps: 0 });
    expect(body.gaps.length).toBeGreaterThan(0);

    const d = await app.inject({ method: "GET", url: "/api/lead-tracker/R1", cookies: mgr });
    expect(d.statusCode).toBe(200);
    expect(d.json().flow.map((s: { key: string }) => s.key)).toEqual(["assigned", "called", "email", "followup", "meeting", "quote", "status"]);
    expect((await app.inject({ method: "GET", url: "/api/lead-tracker/nope", cookies: mgr })).statusCode).toBe(404);

    const writesAfter = t.crm.calls.filter((c) => /^(update|create|convert|add|log|send|complete|transition|write)/.test(c.method)).length;
    expect(writesAfter).toBe(writesBefore);
  });
});
