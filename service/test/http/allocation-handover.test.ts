import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { handOverLead, loadAll, loadConfig, saveConfig } from "../../src/services/allocation.js";

const asg = (id: string, extra: Record<string, unknown> = {}) => ({
  leadId: id, leadName: `Lead ${id}`, tier: "A", leadType: "direct", rowId: "a_direct", rep: "sadhana", createdAt: "2026-11-24T04:00:00.000Z", assignedAt: "2026-11-24T04:30:00.000Z",
  slaDueAt: "2026-11-24T04:35:00.000Z", reassignAt: "2026-11-24T05:00:00.000Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [], ...extra,
});

async function setup() {
  const t = setupEnrichment({ env: { ALLOWED_EMAIL_DOMAINS: "example.com" } });
  const cfg = { ...(await loadConfig(t.deps)), enabled: true };
  cfg.reps = cfg.reps.map((r) => (r.key === "sadhana" ? { ...r, email: "rep1@example.com", zohoUserId: "rep_1" } : r.key === "ravi" ? { ...r, email: "rep2@example.com", zohoUserId: "rep_2" } : r));
  await saveConfig(t.deps, cfg);
  await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ L1: asg("L1"), L2: asg("L2", { rep: "ravi" }), C1: asg("C1", { closed: true, closedReason: "rep" }) }));
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}
const post = (t: Awaited<ReturnType<typeof setup>>, id: string, cookies: Record<string, string>, payload: unknown) =>
  t.app.inject({ method: "POST", url: `/api/allocation/lead/${id}/handover`, cookies, payload: payload as Record<string, unknown> });

describe("handover", () => {
  it("the holder passes the lead to the number's owner (by email); fresh timers, logged; a repeat changes nothing", async () => {
    const t = await setup();
    const a = await handOverLead(t.deps, "L1", "rep2@example.com", "sadhana", "Dialer", "Number owned by another dialer rep: rep2@example.com");
    expect(a).toMatchObject({ rep: "ravi", overrides: 1 });
    expect(a.reassignAt).not.toBe("2026-11-24T05:00:00.000Z"); // fresh timers for the new rep
    expect(a.log.at(-1)).toMatchObject({ kind: "override", rep: "ravi", reason: "Number owned by another dialer rep: rep2@example.com" });
    expect((await handOverLead(t.deps, "L1", "ravi", "sadhana", "Dialer", "again")).overrides).toBe(1); // a retried call from the dialer: nothing changes
    expect((await handOverLead(t.deps, "L1", "ravi", null, "Mgr", "same")).overrides).toBe(1);
  });
  it("refuses another rep's lead, a closed lead, an unknown rep and a missing lead", async () => {
    const t = await setup();
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ ...JSON.parse((await t.deps.stores.kv.get("alloc:assignments"))!), K1: asg("K1", { firstCallAt: "2026-11-24T04:40:00.000Z", outcomePending: true }) }));
    await expect(handOverLead(t.deps, "K1", "ravi", "sadhana", "Dialer", "called already")).rejects.toMatchObject({ status: 409, message: "already_called" });
    await expect(handOverLead(t.deps, "L2", "sadhana", "sadhana", "Dialer", "mine now")).rejects.toMatchObject({ status: 403 });
    await expect(handOverLead(t.deps, "C1", "ravi", "sadhana", "Dialer", "closed")).rejects.toMatchObject({ status: 409 });
    await expect(handOverLead(t.deps, "L1", "nobody@example.com", "sadhana", "Dialer", "who")).rejects.toMatchObject({ status: 400 });
    await expect(handOverLead(t.deps, "NOPE", "ravi", "sadhana", "Dialer", "missing")).rejects.toMatchObject({ status: 404 });
    expect((await loadAll(t.deps)).L1!.rep).toBe("sadhana");
  });
  it("route: a manager may pass any lead; a missing reason is refused", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    expect((await post(t, "L2", mgr, { rep: "sadhana" })).json()).toMatchObject({ error: "reason_required" });
    expect((await post(t, "L2", mgr, { rep: "sadhana", reason: "manager move" })).statusCode).toBe(200);
    expect((await loadAll(t.deps)).L2!.rep).toBe("sadhana");
  });
});
