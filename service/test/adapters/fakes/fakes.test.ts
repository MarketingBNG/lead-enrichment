import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loadAppConfig } from "../../../src/config/load.js";
import type { Clock, IdGen } from "../../../src/ports/index.js";
import { BriefLlmOutput } from "../../../src/schemas/brief.js";
import { DiscoveryExtractionLlmOutput, OutreachDraftLlmOutput } from "../../../src/schemas/llm.js";
import {
  FakeApollo, FakeCrm, FakeFireflies, FakeLlm, FakeNotifier, LlmValidationError, seedDemo,
} from "../../../src/adapters/fakes/index.js";

const config = loadAppConfig(fileURLToPath(new URL("../../../../config", import.meta.url)));
const clock: Clock = { now: () => new Date("2026-03-02T10:00:00.000Z") };
const makeIds = (): IdGen => { let n = 0; return { next: (p) => `${p}_${++n}` }; };
const makeCrm = () => new FakeCrm({ policy: config.policy, clock, ids: makeIds() });

describe("FakeCrm matching", () => {
  it("matches email and LinkedIn case-insensitively, accounts by domain, weak name+domain", async () => {
    const crm = makeCrm();
    crm.addLead({ id: "L1", company: "Acme", lastName: "Smith", email: "Jo@Acme.com" });
    crm.addLead({ id: "L2", company: "Acme", lastName: "Doe", linkedinUrl: "https://www.linkedin.com/in/jdoe/" });
    crm.addLead({ id: "L3", company: "Acme", lastName: "Ng", domain: "acme.com" });
    crm.addLead({ id: "L4", company: "Other", lastName: "Ng", domain: "other.com" });
    crm.addAccount({ id: "A1", name: "Acme", domain: "www.ACME.com" });
    crm.addContact({ id: "C1", lastName: "Smith", email: "jo@acme.com" });
    crm.addContact({ id: "C2", lastName: "Ng", accountId: "A1" });

    const m1 = await crm.findMatches({ email: "JO@acme.COM" });
    expect(m1.leads.map((l) => l.id)).toEqual(["L1"]);
    expect(m1.contacts.map((c) => c.id)).toEqual(["C1"]);

    const m2 = await crm.findMatches({ linkedinUrl: "http://linkedin.com/in/JDOE" });
    expect(m2.leads.map((l) => l.id)).toEqual(["L2"]);

    const m3 = await crm.findMatches({ lastName: "ng", domain: "acme.com" });
    expect(m3.leads.map((l) => l.id)).toEqual(["L3"]);
    expect(m3.accounts.map((a) => a.id)).toEqual(["A1"]);
    expect(m3.contacts.map((c) => c.id)).toEqual(["C2"]);

    const none = await crm.findMatches({ email: "nobody@x.com" });
    expect(none).toEqual({ leads: [], contacts: [], accounts: [] });
  });

  it("createLead sets salesOsManaged and counts writes", async () => {
    const crm = makeCrm();
    const lead = await crm.createLead({ source: "apollo", company: "Acme", lastName: "S", status: "new_enriched", salesOsManaged: false, converted: false, consent: { emailOptOut: false, whatsappConsent: false } });
    expect(lead.salesOsManaged).toBe(true);
    expect(crm.writeCount).toBe(1);
    expect(crm.callsTo("createLead")).toHaveLength(1);
    expect(await crm.listActiveLeads()).toHaveLength(1);
  });
});

describe("FakeCrm Blueprint emulation", () => {
  it("rejects with ZohoValidationError listing missing fields, without writing", async () => {
    const crm = makeCrm();
    crm.addOpportunity({ id: "O1", name: "Deal", stage: "discovery", salesOsManaged: true });
    const err = await crm.transitionStage("O1", "proposal", { amount: 1000 }).catch((e: unknown) => e);
    expect((err as Error).name).toBe("ZohoValidationError");
    expect((err as { missingFields: string[] }).missingFields).toEqual(["stageEvidence", "nextActionAt"]);
    expect((await crm.getOpportunity("O1"))!.stage).toBe("discovery");
    expect(crm.writeCount).toBe(0);
  });

  it("checks dotted discovery paths and accepts when fields are supplied", async () => {
    const crm = makeCrm();
    crm.addOpportunity({ id: "O1", name: "Deal", stage: "discovery", salesOsManaged: true, discovery: { problemStatement: "slow close" } });
    const err = await crm.transitionStage("O1", "qualified_opportunity", {}).catch((e: unknown) => e);
    expect((err as { missingFields: string[] }).missingFields).toEqual(
      ["discovery.useCase", "discovery.timeline", "discovery.budgetSignal", "nextActionAt"]);

    const opp = await crm.transitionStage("O1", "qualified_opportunity", {
      nextActionAt: "2026-03-05T10:00:00.000Z",
      discovery: { useCase: "close automation", timeline: "lt_30d", budgetSignal: "mentioned" },
    });
    expect(opp.stage).toBe("qualified_opportunity");
    expect(opp.discovery.problemStatement).toBe("slow close");
    expect(opp.stageEnteredAt).toBe(clock.now().toISOString());
    expect(crm.writeCount).toBe(1);
  });
});

describe("FakeCrm convertLead", () => {
  it("reuses account by domain, creates contact and discovery opportunity, marks lead converted", async () => {
    const crm = makeCrm();
    crm.addAccount({ id: "A1", name: "Acme Inc", domain: "acme.com" });
    crm.addLead({ id: "L1", company: "Acme", domain: "ACME.com", lastName: "Smith", email: "s@acme.com", ownerId: "rep_1", status: "engaged", salesOsManaged: true, nextAction: "Discovery call", nextActionAt: "2026-03-04T09:00:00.000Z" });
    const r = await crm.convertLead("L1", "Acme - Advisory");
    expect(r.accountId).toBe("A1");
    const opp = (await crm.getOpportunity(r.opportunityId))!;
    expect(opp).toMatchObject({ stage: "discovery", salesOsManaged: true, accountId: "A1", contactId: r.contactId, ownerId: "rep_1", nextAction: "Discovery call", nextActionAt: "2026-03-04T09:00:00.000Z", name: "Acme - Advisory" });
    expect(crm.contacts.get(r.contactId)!.email).toBe("s@acme.com");
    expect((await crm.getLead("L1"))!.converted).toBe(true);
    expect(await crm.listActiveLeads()).toHaveLength(0);
    expect(await crm.listActiveOpportunities()).toHaveLength(1);
    await expect(crm.convertLead("L1", "again")).rejects.toThrow(/already converted/);
  });

  it("creates a new account when no domain match exists", async () => {
    const crm = makeCrm();
    crm.addLead({ id: "L1", company: "Birch", domain: "birch.io", lastName: "B" });
    const r = await crm.convertLead("L1", "Birch deal");
    expect(crm.accounts.get(r.accountId)).toMatchObject({ name: "Birch", domain: "birch.io" });
  });
});

describe("FakeCrm failure injection and inspection", () => {
  it("throws the injected error N times, then succeeds; logs calls", async () => {
    const crm = makeCrm();
    crm.addLead({ id: "L1", company: "A", lastName: "B" });
    const boom = new Error("boom");
    crm.failNext("updateLead", boom, 2);
    await expect(crm.updateLead("L1", { title: "x" })).rejects.toBe(boom);
    await expect(crm.updateLead("L1", { title: "x" })).rejects.toBe(boom);
    expect(crm.writeCount).toBe(0);
    expect((await crm.updateLead("L1", { title: "x" })).title).toBe("x");
    expect(crm.writeCount).toBe(1);
    expect(crm.callsTo("updateLead")).toHaveLength(3);
  });

  it("sendEmail does not dedupe", async () => {
    const crm = makeCrm();
    const req = { approvalId: "rv_1", to: "a@b.com", subject: "s", body: "b", fromUserId: "rep_1", linked: { type: "lead" as const, id: "L1" } };
    await crm.sendEmail(req);
    await crm.sendEmail(req);
    expect(crm.sentEmails.filter((e) => e.approvalId === "rv_1")).toHaveLength(2);
  });

  it("tasks and activities filter by linked record", async () => {
    const crm = makeCrm();
    const linked = { type: "lead" as const, id: "L1" };
    const t = await crm.createTask({ subject: "s", type: "call", dueAt: "2026-03-03T10:00:00.000Z", ownerId: "rep_1", linked, source: "system" });
    await crm.createTask({ subject: "s", type: "call", dueAt: "2026-03-03T10:00:00.000Z", ownerId: "rep_1", linked: { type: "lead", id: "L2" }, source: "system" });
    expect(await crm.openTasks(linked)).toHaveLength(1);
    await crm.completeTask(t.id);
    expect(await crm.openTasks(linked)).toHaveLength(0);
    await crm.logActivity({ type: "email", timestamp: "2026-03-01T00:00:00.000Z", linked });
    await crm.logActivity({ type: "call", timestamp: "2026-03-02T00:00:00.000Z", linked });
    await crm.logActivity({ type: "call", timestamp: "2026-03-02T00:00:00.000Z", linked: { type: "lead", id: "L2" } });
    const acts = await crm.recentActivities(linked, 5);
    expect(acts.map((a) => a.type)).toEqual(["call", "email"]);
  });
});

describe("FakeLlm", () => {
  it("default responders return schema-valid output and record calls", async () => {
    const llm = new FakeLlm();
    const brief = await llm.structured({ task: "brief", system: "s", prompt: "Company: Acme", schema: BriefLlmOutput });
    expect(brief.questions.length).toBeGreaterThanOrEqual(3);
    const draft = await llm.structured({ task: "outreach_draft", system: "s", prompt: "First name: Jo\nCompany: Acme", schema: OutreachDraftLlmOutput });
    expect(draft.body).toContain("Jo");
    expect(llm.calls.map((c) => c.task)).toEqual(["brief", "outreach_draft"]);
  });

  it("discovery responder quotes a sentence from the prompt", async () => {
    const llm = new FakeLlm();
    const prompt = "Transcript:\nRep: Thanks for joining.\nBuyer: Our month-end close is a manual problem that takes ten days. We use spreadsheets.";
    const out = await llm.structured({ task: "discovery_extraction", system: "s", prompt, schema: DiscoveryExtractionLlmOutput });
    const quote = out.fields[0]!.evidence[0]!.quote;
    expect(prompt).toContain(quote);
    expect(quote).toMatch(/manual problem/);
  });

  it("validates output with the passed schema, supports setResponder and failNext", async () => {
    const llm = new FakeLlm();
    llm.setResponder("brief", () => ({ nope: true }));
    await expect(llm.structured({ task: "brief", system: "", prompt: "", schema: BriefLlmOutput })).rejects.toBeInstanceOf(LlmValidationError);
    llm.setResponder("custom", () => ({ n: 3 }));
    expect(await llm.structured({ task: "custom", system: "", prompt: "", schema: z.object({ n: z.number() }) })).toEqual({ n: 3 });
    const err = new Error("rate limited");
    llm.failNext("custom", err);
    await expect(llm.structured({ task: "custom", system: "", prompt: "", schema: z.object({ n: z.number() }) })).rejects.toBe(err);
    expect(llm.callsFor("custom")).toHaveLength(2);
  });
});

describe("other fakes", () => {
  it("FakeApollo pages through queue", async () => {
    const a = new FakeApollo();
    const item = (id: string) => ({ raw: { id }, input: { source: "apollo" as const, sourceRecordId: id, enrichedAt: "2026-03-01T00:00:00.000Z", person: { lastName: "X" }, company: { name: "C", countries: [] }, signals: {} } });
    a.addPage([item("1")]).addPage([item("2")]);
    const p1 = await a.pull(null);
    expect(p1.nextCursor).toBe("page:1");
    const p2 = await a.pull(p1.nextCursor);
    expect(p2.items[0]!.input.sourceRecordId).toBe("2");
    expect(p2.nextCursor).toBeNull();
  });

  it("FakeFireflies and FakeNotifier record", async () => {
    const f = new FakeFireflies();
    f.addMeeting({ providerRef: "m1", title: "t", meetingTime: "2026-03-01T10:00:00.000Z", attendeeEmails: [], summary: "", actionItems: [], sentences: [] });
    expect(await f.listCompletedSince("2026-02-28T00:00:00.000Z")).toEqual(["m1"]);
    expect(await f.getMeeting("nope")).toBeNull();
    const n = new FakeNotifier();
    await n.notify("rep_1", "hi", "/x");
    expect(n.forUser("rep_1")).toEqual([{ userId: "rep_1", message: "hi", link: "/x" }]);
  });

  it("seedDemo creates users, leads and opportunities", async () => {
    const crm = makeCrm();
    seedDemo(crm, clock);
    const users = await crm.listUsers();
    expect(users.map((u) => u.id).sort()).toEqual(["mgr_1", "ops_1", "rep_1", "rep_2"]);
    expect((await crm.listActiveLeads()).length).toBe(3);
    expect((await crm.listActiveOpportunities()).length).toBe(4);
    expect(crm.writeCount).toBe(0);
  });
});
