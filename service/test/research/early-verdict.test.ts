import { expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { evaluateLead } from "../../src/research/orchestrator.js";
import { EARLY_NOTE, savePushConfig, watchStores } from "../../src/services/crm-push.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
it("a new lead's tier is in the CRM while its fact check is still running, then the checked result", async () => {
  const t = setupEnrichment({ config: { enrichment: { gate: { enabled: true }, research: { factCheck: { enabled: true } } } } as never });
  watchStores(t.deps.stores, () => t.deps);
  await savePushConfig(t.deps, { mode: "on", testIds: [], load: false, workflows: false }, "me"); t.clock.advance(1000);
  t.crm.addLead({ id: "L1", lastName: "Rao", firstName: "Asha", company: "Acme", title: "CFO", email: "asha@acme-1.com", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1", createdAt: t.deps.clock.now().toISOString() } as never);
  const real = t.llm.structured.bind(t.llm); let during: string | null | undefined;
  t.llm.structured = (async (a: { task: string }) => { if (a.task.startsWith("lead_factcheck")) { await wait(1200); during = t.crm.pushed.get("L1")?.reason; } return real(a as never); }) as never;
  await evaluateLead(t.deps, "L1", { reason: "new" }); await t.drain(); await wait(1500);
  expect(during).toContain(EARLY_NOTE);
  const end = t.crm.pushed.get("L1")!; expect(end.result).toBeTruthy(); expect(end.reason ?? "").not.toContain(EARLY_NOTE);
});
