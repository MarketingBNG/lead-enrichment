/** AC2 (§17.2): every assigned active lead has a salesperson owner and a next-action date. */
import { describe, expect, it } from "vitest";
import { reconciliation } from "../../src/jobs/index.js";
import { acceptance, clayRow, deliver } from "./harness.js";

describe("AC2 owner and next action", () => {
  it("after ingesting 5 qualified leads, reconciliation finds 0 active leads without owner or nextActionAt", async () => {
    const h = acceptance();
    for (let i = 1; i <= 5; i++) {
      await deliver(h, h.clay(clayRow({ row_id: `r${i}`, last_name: `Lead${i}`, email: `p${i}@co${i}.io`, company_name: `Co ${i}`, company_domain: `co${i}.io` })));
    }
    const leads = await h.crm.listActiveLeads();
    expect(leads).toHaveLength(5);
    const reps = new Set((await h.crm.listUsers()).filter((u) => u.role === "salesperson").map((u) => u.id));
    for (const l of leads) {
      expect(l.status).toBe("assigned");
      expect(reps.has(l.ownerId!)).toBe(true);
      expect(l.nextActionAt).toBeTruthy();
      expect((await h.crm.openTasks({ type: "lead", id: l.id })).length).toBeGreaterThan(0);
    }
    expect(new Set(leads.map((l) => l.ownerId)).size).toBe(2); // round robin across the pool

    const report = await reconciliation(h.deps);
    expect(report.activeLeads).toBe(5);
    expect(report.missingOwner).toEqual([]);
    expect(report.missingNextAction).toEqual([]);
    expect(report.missingStatusOrStage).toEqual([]);
    expect(report.duplicateEmails).toEqual([]);
    expect(report.deadLetters).toBe(0);
  });

  it("reconciliation repairs an active lead whose next action was cleared in the CRM", async () => {
    const h = acceptance();
    await deliver(h, h.clay(clayRow()));
    const lead = [...h.crm.leads.values()][0]!;
    for (const t of h.crm.tasks.values()) if (t.linked.id === lead.id) h.crm.tasks.set(t.id, { ...t, status: "done" });
    h.crm.leads.set(lead.id, { ...lead, nextActionAt: undefined, nextAction: undefined });
    const first = await reconciliation(h.deps);
    expect(first.missingNextAction.map((m) => m.ref.id)).toEqual([lead.id]);
    expect(h.crm.leads.get(lead.id)!.nextActionAt).toBeTruthy();
    const second = await reconciliation(h.deps);
    expect(second.missingNextAction).toEqual([]);
  });
});
