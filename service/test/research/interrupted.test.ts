import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { evaluateLead, INTERRUPTED_ERROR, researchKey } from "../../src/research/orchestrator.js";
import { utcDay } from "../../src/enrichment/orchestrator.js";

const GATED = { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall" } } as never;

function setup() {
  const t = setupEnrichment({ config: GATED });
  t.crm.addLead({ id: "L1", lastName: "Rao", firstName: "Asha", company: "Acme", title: "Founder", email: "asha@acme.com", domain: "acme.com", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" });
  const day = utcDay(t.deps.clock.now());
  const key = researchKey("L1", day);
  const failed = async (requestKey: string, error: string) => {
    const { record } = await t.deps.stores.research.create({ zohoLeadId: "L1", requestKey, reason: "on_demand", day, status: "requested" });
    await t.deps.stores.research.complete(record.id, { status: "failed", error });
  };
  return { t, day, key, failed };
}

describe("research cut off by a server restart", () => {
  it("does not count as a failed try: research can run again straight away", async () => {
    const { t, key, failed } = setup();
    await failed(key, INTERRUPTED_ERROR);
    await failed(`${key}:retry1`, INTERRUPTED_ERROR);
    await failed(`${key}:retry2`, INTERRUPTED_ERROR);
    await failed(`${key}:retry3`, INTERRUPTED_ERROR);
    const r = await evaluateLead(t.deps, "L1", { reason: "on_demand" });
    expect(r.status).toBe("queued");
    expect((await t.deps.stores.research.byRequestKey(`${key}:retry4`))?.status).toBe("requested");
  });

  it("real failures still stop research for the day after 3", async () => {
    const { t, key, failed } = setup();
    await failed(key, "bad AI answer");
    await failed(`${key}:retry1`, "bad AI answer");
    await failed(`${key}:retry2`, "bad AI answer");
    const r = await evaluateLead(t.deps, "L1", { reason: "on_demand", force: true });
    expect(r.status).toBe("already_requested");
  });

  it("a same-day title hold re-runs on its own key chain after a restart cut-off", async () => {
    const { t, day, key, failed } = setup();
    const hold = { outcome: "hold", reasons: ["not_decision_maker"], dm: "not_decision_maker", dmSource: "title", preScore: 0, matchedSignals: [], failedGates: [], basis: "tier0", evaluatedAt: t.deps.clock.now().toISOString(), gateVersion: "test" } as never;
    await t.deps.stores.research.create({ zohoLeadId: "L1", requestKey: key, reason: "new", day, status: "skipped", gate: hold });
    await failed(`${key}:od`, INTERRUPTED_ERROR);
    const r = await evaluateLead(t.deps, "L1", { reason: "on_demand" });
    expect(r.status).toBe("queued");
    expect((await t.deps.stores.research.byRequestKey(`${key}:od:retry1`))?.status).toBe("requested");
  });
});
