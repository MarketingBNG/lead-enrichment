import { describe, expect, it, vi } from "vitest";
import { withoutOwnPushes } from "../../src/adapters/own-pushes.js";
import { buildPush, checkGuard, dropEarly, EARLY_NOTE, filledReport, saveStrictFill, sendEarly, crmPushTick, fit, loadPushConfig, previewPush, savePushConfig, takeBack, watchStores } from "../../src/services/crm-push.js";
import { allocateLead, loadConfig, loadAll, saveConfig } from "../../src/services/allocation.js";
import { leadMirrorSync } from "../../src/services/lead-mirror.js";
import { needsAction } from "../../src/core/needs-action.js";
import { makeTestDeps } from "../helpers/deps.js";
import { counted, forgetLeft } from "../../src/util/api-usage.js";

const DATA = { company: { found: true, summary: "Makes things", industry: "X", employeeRange: "11-50", hqCountry: "India", usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: "https://a.com", signals: ["Hiring"], publiclyListed: false },
  poc: { decisionMaker: "yes", confirmedTitle: "Founder", reasoning: "Listed on the site", linkedinFound: true, linkedinUrl: "https://www.linkedin.com/in/asha" }, details: { revenueRange: "$1M", annualRevenueUsd: 1_000_000, revenueBasis: "estimated" },
  outreach: { openingLine: "Hello", talkingPoints: ["One"] }, sources: [], confidence: "high", check: { verified: ["pocRole"], downgraded: [], registry: false, aiConfidence: "high" } };
const GATE = { outcome: "pass", reasons: [], dm: "decision_maker", dmSource: "research", dmBasis: "research", preScore: 65, priority: "P2", tierReason: "Tier B: good", matchedSignals: [], failedGates: [], basis: "research", evaluatedAt: "2026-12-24T05:00:00.000Z", gateVersion: "1" };

const setup = async (mode: "off" | "test" | "on" = "on", load = false) => {
  const t = makeTestDeps({ now: "2026-12-24T05:30:00.000Z" });
  const raw = t.crm, d = t.deps;
  d.crm = withoutOwnPushes(raw, () => d.stores.crmPush);
  const lead = (id: string, extra: object = {}) => raw.addLead({ id, firstName: "Asha", lastName: id, company: `Co ${id}`, email: `${id}@co.com`, leadSource: "Calendly", createdAt: d.clock.now().toISOString(), lastActivityAt: "2026-12-10T05:00:00.000Z", ...extra } as never);
  let n = 0;
  const research = async (id: string, gate: object = {}, data: object = {}) => {
    const { record } = await d.stores.research.create({ zohoLeadId: id, requestKey: `r${++n}`, reason: "on_demand", day: "2026-12-24", status: "requested" } as never);
    await d.stores.research.complete(record.id, { status: "done", data: { ...DATA, ...data } as never, gate: { ...GATE, ...gate } as never }); return record.id;
  };
  if (mode !== "off") await savePushConfig(d, { mode, testIds: ["L1"], load, workflows: false }, "me");
  t.clock.advance(1000);
  const guard = async () => d.stores.kv.set("crmpush:config", JSON.stringify({ ...(await loadPushConfig(d)), guardAt: "2026-12-24T05:00:00.000Z" }));
  const tick = async () => { const r = await crmPushTick(d); t.clock.advance(60_000); return r; };
  return { t, d, raw, lead, research, tick, guard };
};

describe("lead data goes to the CRM", () => {
  it("off sends nothing", async () => { const s = await setup("off"); s.lead("L1"); await s.research("L1"); expect(await s.tick()).toBeNull(); expect(s.raw.pushes).toEqual([]); });
  it("test mode sends only the listed leads", async () => {
    const s = await setup("test"); for (const id of ["L1", "L2"]) { s.lead(id); await s.research(id); }
    await s.d.stores.crmPush!.mark(["L2"], s.d.clock.now().toISOString()); await s.tick(); await s.tick();
    expect(s.raw.pushes.map((p) => p.id)).toEqual(["L1"]);
  });
  it("on: new leads; old ones only with load; unchanged ones once", async () => {
    const s = await setup("on"); s.lead("OLD", { createdAt: "2026-11-01T00:00:00.000Z" }); s.lead("NEW"); await s.research("OLD"); await s.research("NEW");
    for (let i = 0; i < 4; i++) await s.tick();
    expect(s.raw.pushes.map((p) => p.id)).toEqual(["NEW"]);
    expect(s.raw.pushes[0]!.own).toMatchObject({ tier: "B", result: "Pass", score: 65, decisionMaker: "Yes: Founder", summary: "Makes things", duplicate: false });
    await savePushConfig(s.d, { mode: "on", testIds: [], load: true, workflows: false }, "me"); for (let i = 0; i < 3; i++) await s.tick();
    expect(s.raw.pushes.map((p) => p.id)).toEqual(["NEW", "OLD"]);
    expect(s.raw.pushes[1]!.own.readyAt! < "2026-12-24T05:31").toBe(true);
  });
  it("every way of saving lead data triggers a push within seconds", async () => {
    vi.useFakeTimers();
    try {
      const s = await setup("on"); s.lead("L1"); const st = s.d.stores; watchStores(st, () => s.d);
      const goes = async (what: string, fn: () => Promise<unknown>) => { const n = s.raw.pushes.length; await fn(); s.t.clock.advance(5000); await vi.advanceTimersByTimeAsync(2100); await vi.waitFor(() => expect(s.raw.pushes.length, what).toBe(n + 1)); await vi.advanceTimersByTimeAsync(50); };
      let rid = ""; await goes("complete", async () => { rid = await s.research("L1"); });
      await goes("setGate", () => st.research.setGate(rid, { ...GATE, priority: "P1" } as never));
      await goes("setData", () => st.research.setData(rid, { ...DATA, company: { ...DATA.company, summary: "New" } } as never));
      await goes("setFeedback", () => st.research.setFeedback(rid, "company", { verdict: "correct", by: "m", at: "2026-12-24T05:40:00.000Z" }));
      await goes("note", () => st.overlay!.addNote({ id: "n1", linked: { type: "lead", id: "L1" }, title: "T", body: "B" }));
      await goes("linkedin", () => st.kv.set("lead:linkedin:L1", JSON.stringify({ url: "https://linkedin.com/in/x", by: "m", at: "2026-12-24T05:40:00.000Z" })));
      await goes("skipped", async () => { await st.research.create({ zohoLeadId: "L1", requestKey: "z", reason: "on_demand", day: "2026-12-25", status: "skipped", gate: { ...GATE, outcome: "hold", reasons: ["dm_unknown"] } } as never); });
      expect(s.raw.pushes.at(-1)!.own).toMatchObject({ result: "Hold" }); expect(s.raw.pushes.at(-1)!.own.readyAt).toBe(s.raw.pushes[0]!.own.readyAt); expect(s.raw.pushes.at(-1)!.own.reason).toContain("role unknown");
    } finally { vi.useRealTimers(); }
  });
  it("an allocation change is sent too", async () => {
    const s = await setup("on"); s.lead("L1"); await s.research("L1"); await s.tick();
    await saveConfig(s.d, { ...(await loadConfig(s.d)), enabled: true }); await allocateLead(s.d, "L1", GATE as never); expect((await loadAll(s.d)).L1!.rep).toBe("sadhana");
    s.t.clock.advance(1000); await s.tick(); await s.tick();
    expect(s.raw.pushes.length).toBe(2); expect(s.raw.pushes[1]!.own.history).toContain("Now with: Sadhana");
  });
  it("the CRM is down: research is saved, and it is sent later", async () => {
    const s = await setup("on"); s.lead("L1"); await s.research("L1"); const real = s.raw.pushLeadData.bind(s.raw);
    s.raw.pushLeadData = async () => { throw new Error("503"); }; expect((await s.tick())!.failed).toBe(1);
    expect((await s.d.stores.crmPush!.stats()).waiting).toBe(1);
    s.raw.pushLeadData = real; s.t.clock.advance(10 * 60_000); await s.tick(); expect(s.raw.pushes.length).toBe(1); expect((await s.d.stores.crmPush!.stats()).waiting).toBe(0);
  });
  it("one refused lead does not stop the others", async () => {
    const s = await setup("on"); for (const id of ["L1", "L2", "L3"]) { s.lead(id); await s.research(id); }
    const real = s.raw.pushLeadData.bind(s.raw); s.raw.pushLeadData = async (id, ...a) => { if (id === "L2") throw Object.assign(new Error("bad"), { name: "ZohoValidationError" }); return real(id, ...a); };
    await s.tick(); expect(s.raw.pushes.map((p) => p.id).sort()).toEqual(["L1", "L3"]);
  });
  it("Ready At is set once and stays, whatever the tier or a later hold; leads on hold get one too, duplicates and leads with no tier do not", async () => {
    const s = await setup("on"); s.lead("L1"); const id = await s.research("L1"); await s.tick(); const first = s.raw.pushed.get("L1")!.readyAt; expect(first).toBeTruthy();
    await s.d.stores.research.setGate(id, { ...GATE, priority: "P1" } as never); await s.tick(); expect(s.raw.pushed.get("L1")).toMatchObject({ tier: "A", readyAt: first });
    await s.d.stores.research.setGate(id, { ...GATE, outcome: "hold", reasons: ["dm_unknown"] } as never); await s.tick(); expect(s.raw.pushed.get("L1")).toMatchObject({ result: "Hold", readyAt: first });
    s.lead("H1"); await s.research("H1", { outcome: "hold", reasons: ["needs_review"], priority: "P3" }); s.lead("D1"); await s.research("D1", { outcome: "hold", reasons: ["duplicate_lead"] }); s.lead("N1"); await s.research("N1", { outcome: "hold", reasons: ["research_failed"], priority: undefined }); await s.tick();
    expect(s.raw.pushed.get("H1")).toMatchObject({ tier: "C", result: "Hold", duplicate: false }); expect(s.raw.pushed.get("H1")!.readyAt).toBeTruthy();
    expect(s.raw.pushed.get("D1")).toMatchObject({ duplicate: true, readyAt: null }); expect(s.raw.pushed.get("N1")).toMatchObject({ tier: null, readyAt: null });
  });
  it("of two leads for one person only the newer one is the duplicate, also when they are on hold", async () => {
    const s = await setup("on"); const both = { phone: "+91 98765 43210", email: undefined }; s.lead("P1", both); s.lead("P2", both); for (const x of ["P1", "P2"]) await s.research(x, { outcome: "hold", reasons: ["needs_review"] }); await leadMirrorSync(s.d); await s.tick();
    expect([s.raw.pushed.get("P1")!.duplicate, s.raw.pushed.get("P2")!.duplicate]).toEqual([false, true]);
  });
});

describe("empty CRM fields", () => {
  it("are filled only after the guard check, never replaced, and only once", async () => {
    const s = await setup("on"); s.lead("L1"); s.lead("L2", { title: "Accountant", linkedinUrl: "https://linkedin.com/in/theirs" });
    const id = await s.research("L1"); await s.research("L2"); await s.tick(); expect(s.raw.pushes.map((p) => p.fill)).toEqual([{}, {}]);
    await s.guard(); await s.d.stores.research.setData(id, { ...DATA, confidence: "low" } as never); await s.tick();
    expect(s.raw.pushes.filter((p) => p.id === "L1").at(-1)!.fill).toEqual({ title: "Founder", linkedinUrl: "https://www.linkedin.com/in/asha" });
    expect((await s.raw.getLead("L2"))).toMatchObject({ title: "Accountant", linkedinUrl: "https://linkedin.com/in/theirs" });
    s.raw.addLead({ ...(await s.raw.getLead("L1"))!, title: undefined } as never); // a person clears it: it stays cleared
    await s.d.stores.research.setData(id, DATA as never); await s.tick(); expect((await s.raw.getLead("L1"))!.title).toBeUndefined();
  });
  it("nothing is filled from doubtful, rejected or wrong research, and estimates never become revenue", async () => {
    const s = await setup("on"); s.lead("L1");
    const fill = async (gate: object, data: object = {}) => { s.t.clock.advance(1000); await s.research("L1", gate, data); const rows = await s.d.stores.research.forLead("L1"); return (await buildPush(s.d, "L1", { lead: (await s.raw.getLead("L1")) as never, rows: [rows[0]!], cfg: await loadConfig(s.d), all: {} })).fill; };
    expect(await fill({})).not.toHaveProperty("annualRevenue");
    expect(await fill({}, { details: { annualRevenueUsd: 50_000, revenueBasis: "stated" }, check: { verified: ["company", "pocRole"] } })).toHaveProperty("annualRevenue", 50_000);
    expect(await fill({}, { details: { annualRevenueUsd: 638e9, revenueBasis: "stated" }, check: { verified: ["company"] } })).not.toHaveProperty("annualRevenue");
    expect(await fill({}, { details: { annualRevenueUsd: 295, revenueBasis: "stated" }, check: { verified: ["company"] } })).not.toHaveProperty("annualRevenue");
    expect(await fill({}, { details: { annualRevenueUsd: 50_000, revenueBasis: "stated" } })).not.toHaveProperty("annualRevenue");
    for (const [x, ok] of [["Director (LinkedIn); Managing Director in one registry snapshot", false], ["CEO per Tracxn", false], ["Mr", false], ["India", false], ["-", false], ["Owner, not confirmed", false], ["Co-Founder & C.T.O.", true], ["Founder & Chief Executive Officer", true], ["Owner / Promoter", true]] as const) expect("title" in (await fill({}, { poc: { ...DATA.poc, confirmedTitle: x } })), x).toBe(ok);
    expect(await fill({ outcome: "hold", reasons: ["company_mismatch"] })).toEqual({});
    expect(await fill({ review: { decision: "reject", by: "m", at: "2026-12-24T05:00:00.000Z" } })).toEqual({});
  });
  it("the guard check runs only on a test lead and opens filling only when the CRM refuses", async () => {
    const s = await setup("test"); s.lead("L1"); await expect(checkGuard(s.d, "L2")).rejects.toThrow("not_a_test_lead");
    expect((await checkGuard(s.d, "L1")).ok).toBe(true); expect((await loadPushConfig(s.d)).guardAt).toBeTruthy();
    s.raw.pushLeadData = async () => ({ status: "written" }); expect((await checkGuard(s.d, "L1")).ok).toBe(false); expect((await loadPushConfig(s.d)).guardAt).toBeUndefined();
  });
});

describe("our own writes are not contact with the lead", () => {
  it("last activity stays what it was, over many pushes, until something real happens", async () => {
    const s = await setup("on"); s.lead("L1"); await s.guard(); const id = await s.research("L1");
    for (let i = 0; i < 4; i++) { await s.d.stores.research.setData(id, { ...DATA, confidence: String(i) } as never); await s.tick(); const l = (await s.d.crm.getLead("L1"))!; expect(l.lastActivityAt).toBe("2026-12-10T05:00:00.000Z"); expect(l.title).toBeUndefined(); expect((await s.d.crm.listLeads({ limit: 10 })).items[0]!.lastActivityAt).toBe("2026-12-10T05:00:00.000Z"); }
    expect(s.raw.pushes.length).toBe(4);
    expect(needsAction({ status: "Follow-up", createdAt: "2026-12-01T00:00:00.000Z", lastActivityAt: (await s.d.crm.getLead("L1"))!.lastActivityAt!, modifiedAt: "2026-12-24T05:40:00.000Z" }, s.d.clock.now())?.kind).toBe("followup");
    s.raw.addLead({ ...(await s.raw.getLead("L1"))!, lastActivityAt: "2026-12-24T09:00:00.000Z" } as never); expect((await s.d.crm.getLead("L1"))!.lastActivityAt).toBe("2026-12-24T09:00:00.000Z");
  });
  it("an answer that never came back is still known as ours", async () => {
    const s = await setup("on"); s.lead("L1"); await s.research("L1"); const real = s.raw.pushLeadData.bind(s.raw);
    s.raw.pushLeadData = async (...a) => { await real(...a); throw new Error("timeout"); }; await s.tick();
    expect((await s.d.crm.getLead("L1"))!.lastActivityAt).toBe("2026-12-10T05:00:00.000Z");
    s.raw.pushLeadData = real; s.t.clock.advance(10 * 60_000); await s.tick(); expect((await s.d.crm.getLead("L1"))!.lastActivityAt).toBe("2026-12-10T05:00:00.000Z");
  });
});
describe("found in review (24 Dec 2026)", () => {
  const lose = (s: Awaited<ReturnType<typeof setup>>, lands: boolean) => { const real = s.raw.pushLeadData.bind(s.raw); s.raw.pushLeadData = async (id, own, fill, o) => { if (lands) await real(id, own, fill, o); else await o?.beforeWrite?.({ lastActivityAt: (await s.raw.getLead(id))!.lastActivityAt!, modifiedAt: (await s.raw.getLead(id))!.modifiedAt!, fill }); throw new Error("timeout"); }; return () => { s.raw.pushLeadData = real; }; };
  it("a follow-up with no contact time stays due after a push", async () => {
    const s = await setup("on"); s.lead("L1", { modifiedAt: "2026-12-01T05:00:00.000Z", lastActivityAt: undefined }); await s.research("L1"); await s.tick();
    const l = (await s.d.crm.listLeads({ limit: 5 })).items[0]!; expect(l.touchedAt).toBe("2026-12-01T05:00:00.000Z"); expect(l.lastActivityAt).toBeUndefined();
    expect(needsAction({ ...l, status: "Follow-up" }, s.d.clock.now())?.kind).toBe("followup");
    s.raw.addLead({ ...(await s.raw.getLead("L1"))!, modifiedAt: "2026-12-24T09:00:00.000Z" } as never); expect((await s.d.crm.listLeads({ limit: 5 })).items[0]!.touchedAt).toBeUndefined();
  });
  it("a disputed title is not filled", async () => {
    const s = await setup("on"); s.lead("L1"); await s.research("L1", { matchedSignals: ["apollo_title_conflict"] }); const rows = await s.d.stores.research.forLead("L1");
    expect((await buildPush(s.d, "L1", { lead: (await s.raw.getLead("L1")) as never, rows, cfg: await loadConfig(s.d), all: {} })).fill).not.toHaveProperty("title");
  });
  it("a confirmed title is filled; a head count our research contradicts is not", async () => {
    const s = await setup("on"); s.lead("L1"); await s.research("L1", { matchedSignals: ["apollo_title_confirms_dm"] });
    const fill = async (n: number) => { const { record } = await s.d.stores.enrichment.createRequest({ zohoLeadId: "L1", provider: "apollo", requestKey: `e${n}`, reason: "on_demand", day: "2026-12-24" }); s.t.clock.advance(1000); await s.d.stores.enrichment.complete(record.id, { status: "done", data: { employeeCount: n } }); return (await buildPush(s.d, "L1", { lead: (await s.raw.getLead("L1")) as never, rows: await s.d.stores.research.forLead("L1"), cfg: await loadConfig(s.d), all: {} })).fill; };
    expect(await fill(200)).not.toHaveProperty("employeeCount"); expect(await fill(5)).not.toHaveProperty("employeeCount"); expect(await fill(30)).toMatchObject({ employeeCount: 30, title: "Founder" });
  });
  it("the guard check leaves the test lead complete, and its write is ours", async () => {
    const s = await setup("test"); s.lead("L1"); await s.research("L1"); await checkGuard(s.d, "L1");
    expect(s.raw.pushed.get("L1")!.readyAt).toBeTruthy(); expect((await s.d.crm.getLead("L1"))!.lastActivityAt).toBe("2026-12-10T05:00:00.000Z");
  });
  it("test mode and back: a new lead that could not be sent is still sent", async () => {
    const s = await setup("on"); s.lead("L9"); await s.research("L9"); const back = lose(s, false); await s.tick(); back();
    await savePushConfig(s.d, { mode: "test", testIds: ["L1"], load: false, workflows: false }, "me"); await s.tick();
    await savePushConfig(s.d, { mode: "on", testIds: [], load: false, workflows: false }, "me"); s.t.clock.advance(10 * 60_000); await s.tick(); expect(s.raw.pushes.map((p) => p.id)).toEqual(["L9"]);
  });
  it("passing the guard check sends the empty fields of leads already sent", async () => {
    const s = await setup("on"); s.lead("L1"); await s.research("L1"); await s.tick(); await s.guard(); await s.tick(); expect(s.raw.pushes[1]!.fill).toHaveProperty("title", "Founder"); await s.tick(); expect(s.raw.pushes.length).toBe(2);
  });
  it("a write that did not land still fills later; one that did is not contact, even after two lost answers", async () => {
    for (const [a, b] of [[false, false], [true, false], [false, true], [true, true]]) {
      const s = await setup("on"); s.lead("L1"); await s.guard(); await s.research("L1");
      for (const lands of [a!, b!]) { const back = lose(s, lands); await s.tick(); back(); s.t.clock.advance(10 * 60_000); expect((await s.d.crm.getLead("L1"))!.lastActivityAt).toBe("2026-12-10T05:00:00.000Z"); }
      await s.tick(); expect((await s.raw.getLead("L1"))!.title).toBe("Founder"); const l = (await s.d.crm.getLead("L1"))!; expect([l.lastActivityAt, l.title]).toEqual(["2026-12-10T05:00:00.000Z", undefined]);
    }
  });
  it("a lead whose arrival time is not known yet waits instead of being dropped", async () => {
    const s = await setup("on"); s.lead("L1", { createdAt: undefined }); await s.research("L1"); await s.tick(); expect(s.raw.pushes).toEqual([]); expect((await s.d.stores.crmPush!.stats()).waiting).toBe(1);
    s.raw.addLead({ ...(await s.raw.getLead("L1"))!, createdAt: s.d.clock.now().toISOString() } as never); s.t.clock.advance(60_000); await s.tick(); expect(s.raw.pushes.length).toBe(1);
  });
  it("the CRM's rules run once, also after a lost answer", async () => {
    const s = await setup("on"); await savePushConfig(s.d, { mode: "on", testIds: [], load: false, workflows: true }, "me"); s.lead("L1"); await s.research("L1");
    const back = lose(s, true); await s.tick(); back(); s.t.clock.advance(10 * 60_000); await s.tick(); expect(s.raw.pushes.map((p) => p.workflows)).toEqual([true, false]);
  });
  it("a lead that cannot be built backs off, and only a stuck one alerts", async () => {
    const s = await setup("on"); s.lead("L1"); await s.research("L1"); s.d.stores.audit.forRecord = async () => { throw new Error("db"); };
    await s.tick(); expect((await s.d.stores.crmPush!.get(["L1"]))[0]).toMatchObject({ fails: 1, error: "db" }); const told = () => s.t.notifier.notifications.filter((x: { message: string }) => /could not be sent/.test(x.message)).length; expect(told()).toBe(0);
    for (let i = 0; i < 6; i++) { s.t.clock.advance(60 * 60_000); await s.tick(); } expect(told()).toBe(1);
  });
  it("a new lead goes before a waiting load", async () => {
    const s = await setup("on"); await s.d.stores.crmPush!.mark(Array.from({ length: 200 }, (_, i) => `O${i}`), "2026-12-23T05:30:00.000Z"); s.lead("L1"); await s.d.stores.crmPush!.mark(["L1"], s.d.clock.now().toISOString());
    expect((await s.d.stores.crmPush!.due(s.d.clock.now().toISOString(), 1))[0]!.leadId).toBe("L1");
  });
});
describe("within a minute", () => {
  const start = async (s: Awaited<ReturnType<typeof setup>>) => (await s.d.stores.research.create({ zohoLeadId: "L1", requestKey: "slow", reason: "new", day: "2026-12-24", status: "requested" } as never)).record;
  it("the first verdict goes out while the fact check runs; the checked one replaces it and Ready At stays", async () => {
    const s = await setup("on"); s.lead("L1"); const rec = await start(s);
    await sendEarly(s.d, rec, DATA as never, GATE as never); await s.tick();
    expect(s.raw.pushed.get("L1")).toMatchObject({ tier: "B", result: "Pass" }); expect(s.raw.pushed.get("L1")!.reason).toContain(EARLY_NOTE); const at = s.raw.pushed.get("L1")!.readyAt; expect(at).toBeTruthy();
    dropEarly("L1"); await s.tick(); expect(s.raw.pushes.length).toBe(1); // still running: what was sent stays
    await s.d.stores.research.complete(rec.id, { status: "done", data: DATA as never, gate: { ...GATE, priority: "P1" } as never }); await s.d.stores.crmPush!.mark(["L1"], s.d.clock.now().toISOString()); s.t.clock.advance(120_000); await s.tick();
    expect(s.raw.pushed.get("L1")).toMatchObject({ tier: "A", readyAt: at }); expect(s.raw.pushed.get("L1")!.reason).not.toContain(EARLY_NOTE);
  });
  it("a fact check that fails the lead puts it on hold and Ready At stays; a finished research is never overtaken by its first verdict", async () => {
    const s = await setup("on"); s.lead("L1"); const rec = await start(s); await sendEarly(s.d, rec, DATA as never, GATE as never); await s.tick(); dropEarly("L1");
    await s.d.stores.research.complete(rec.id, { status: "done", data: DATA as never, gate: { ...GATE, outcome: "hold", reasons: ["fact_check_failed"] } as never }); await s.d.stores.crmPush!.mark(["L1"], s.d.clock.now().toISOString()); await s.tick();
    expect(s.raw.pushed.get("L1")).toMatchObject({ result: "Hold" }); expect(s.raw.pushed.get("L1")!.readyAt).toBeTruthy(); const n = s.raw.pushes.length;
    await sendEarly(s.d, rec, DATA as never, GATE as never); await s.tick(); expect(s.raw.pushes.length).toBe(n);
  });
  it("a first verdict put there too late never hides the finished one", async () => {
    const s = await setup("on"); s.lead("L1"); const rec = await start(s); const get = s.d.stores.research.get.bind(s.d.stores.research);
    s.d.stores.research.get = async (id) => { const r = await get(id); await s.d.stores.research.complete(rec.id, { status: "done", data: DATA as never, gate: { ...GATE, priority: "P3" } as never }); return r; };
    await sendEarly(s.d, rec, DATA as never, GATE as never); await s.tick(); expect(s.raw.pushed.get("L1")!.tier).toBe("C"); expect(s.raw.pushed.get("L1")!.reason).not.toContain(EARLY_NOTE);
  });
  it("the load waits while the CRM's credits are low and goes on by itself; new leads are sent either way", async () => {
    const said = (n: number) => counted("zoho", "t", 0, async () => 1, () => ({ status: 200, remaining: n }));
    try {
      const s = await setup("on", true); s.lead("OLD", { createdAt: "2026-11-01T00:00:00.000Z" }); s.lead("NEW"); await s.research("OLD"); await s.research("NEW");
      await said(0); await s.tick(); await s.tick(); expect(s.raw.pushes.map((p) => p.id)).toEqual(["NEW"]);
      await said(90_000); await s.tick(); expect(s.raw.pushes.map((p) => p.id)).toEqual(["NEW", "OLD"]);
    } finally { forgetLeft(); }
  });
  it("loadSince sends that part although credits are low, and stops when the CRM refuses", async () => {
    const said = (status: number) => counted("zoho", "t", 0, async () => 1, () => ({ status, remaining: 0 }));
    try {
      const s = await setup("on", true); for (const [id, at] of [["NOV", "2026-11-05T00:00:00.000Z"], ["NOV2", "2026-11-06T00:00:00.000Z"], ["OCT", "2026-10-05T00:00:00.000Z"]] as const) { s.lead(id, { createdAt: at }); await s.research(id); }
      await leadMirrorSync(s.d); await said(429); const on = () => savePushConfig(s.d, { mode: "on", testIds: [], load: true, workflows: false, loadSince: "2026-11-01T00:00:00.000Z" }, "me");
      await on(); await s.tick(); expect(s.raw.pushes).toEqual([]); forgetLeft(); await said(200); await on(); await s.tick(); await s.tick();
      expect(s.raw.pushes.map((p) => p.id).sort()).toEqual(["NOV", "NOV2"]); expect(s.raw.pushes[0]!.own.readyAt! < "2026-12-24T05:32").toBe(true);
    } finally { forgetLeft(); }
  });
  it("a copy stopped in the middle of a run holds the others up for a minute at most, and a long run keeps its place", async () => {
    const s = await setup("on"); let held: { by: string; at: number } | null = { by: "stopped copy", at: s.d.clock.now().getTime() }; let renewed = 0;
    s.d.stores.kv.tryLease = async (_k, by, ttl) => { const now = s.d.clock.now().getTime(); if (held && held.by !== by && now - held.at < ttl) return false; if (held?.by === by) renewed++; held = { by, at: now }; return true; };
    s.d.stores.kv.releaseLease = async () => { held = null; };
    for (let i = 0; i < 30; i++) { s.lead(`L${i}`); await s.research(`L${i}`); }
    expect(await s.tick()).toBeNull(); s.t.clock.advance(1000); expect((await s.tick())!.sent).toBe(30); expect(renewed).toBeGreaterThanOrEqual(3); expect(held).toBeNull();
  });
  it("a lead changed a moment ago gets its tier now and its empty fields a minute later", async () => {
    const s = await setup("on"); s.lead("L1"); await s.guard(); await s.research("L1"); const real = s.raw.pushLeadData.bind(s.raw); let hot = true;
    s.raw.pushLeadData = async (id, own, fill, o) => (hot && Object.keys(fill).length ? { status: "busy" } : real(id, own, fill, o));
    await s.tick(); expect(s.raw.pushes.map((p) => [p.own.tier, p.fill])).toEqual([["B", {}]]); hot = false; s.t.clock.advance(60_000); await s.tick(); expect(s.raw.pushes[1]!.fill).toHaveProperty("title"); await s.tick(); expect(s.raw.pushes.length).toBe(2);
  });
});
describe("stricter rules for empty CRM fields, and taking back our own (25 Dec 2026)", () => {
  /** The lookup returned another person at another company. */
  const wrongPerson = async (s: Awaited<ReturnType<typeof setup>>, id: string) => {
    const { record } = await s.d.stores.enrichment.createRequest({ zohoLeadId: id, provider: "apollo", requestKey: `k${id}`, reason: "backfill", day: "2026-12-24" });
    await s.d.stores.enrichment.complete(record.id, { status: "done", data: { title: "Services Manager", linkedinUrl: "https://www.linkedin.com/in/other-man", employeeCount: 102_000, companyDomain: "bigtelecom.example", raw: { first_name: "Vikram", last_name: "Rao", organization: { name: "Big Telecom" } } } });
  };
  const NO_SIZE = { company: { ...DATA.company, employeeRange: "unknown" } };
  const ready = async () => { const s = await setup("on"); s.lead("L1", { lastName: "Mehta" }); await s.guard(); await wrongPerson(s, "L1"); return s; };
  it("off (the default): fills exactly as before; on: nothing that is not proven, but Sales OS's own fields still go", async () => {
    const off = await ready(); await off.research("L1", {}, NO_SIZE); await off.tick(); expect((await loadPushConfig(off.d)).strictFill).toBeUndefined();
    expect(off.raw.pushes[0]!.fill).toEqual({ title: "Services Manager", linkedinUrl: "https://www.linkedin.com/in/other-man", employeeCount: 102_000 });
    const on = await ready(); await saveStrictFill(on.d, true, "me"); await on.research("L1", {}, NO_SIZE); await on.tick();
    expect(on.raw.pushes[0]!.fill).toEqual({}); expect(on.raw.pushes[0]!.own).toMatchObject({ tier: "B", result: "Pass" });
    on.lead("GOOD"); await on.research("GOOD"); await on.tick(); expect(on.raw.pushes.at(-1)!).toMatchObject({ id: "GOOD", fill: { title: "Founder", linkedinUrl: "https://www.linkedin.com/in/asha" } });
  });
  it("switching it on or off sends no lead again, and a mode change or the guard check keeps it", async () => {
    const s = await ready(); await s.research("L1", {}, NO_SIZE); await s.tick(); const n = s.raw.pushes.length;
    for (const on of [true, false, true]) { await saveStrictFill(s.d, on, "me"); for (let i = 0; i < 3; i++) await s.tick(); expect(s.raw.pushes.length).toBe(n); }
    await savePushConfig(s.d, { mode: "test", testIds: ["L1"], load: false, workflows: false }, "me"); expect(await loadPushConfig(s.d)).toMatchObject({ mode: "test", strictFill: true, guardAt: expect.any(String), from: expect.any(String) });
    await checkGuard(s.d, "L1"); expect((await loadPushConfig(s.d)).strictFill).toBe(true);
    await savePushConfig(s.d, { mode: "on", testIds: [], load: false, workflows: false }, "me"); await saveStrictFill(s.d, false, "me"); expect(await loadPushConfig(s.d)).not.toHaveProperty("strictFill"); expect(await loadPushConfig(s.d)).toMatchObject({ mode: "on", guardAt: expect.any(String) });
  });
  it("on: a first verdict fills nothing, the checked one does", async () => {
    const s = await setup("on"); s.lead("L1"); await s.guard(); await saveStrictFill(s.d, true, "me");
    const { record } = await s.d.stores.research.create({ zohoLeadId: "L1", requestKey: "q", reason: "on_demand", day: "2026-12-24", status: "requested" } as never);
    await sendEarly(s.d, record as never, DATA as never, GATE as never); await s.tick(); expect(s.raw.pushes.at(-1)!.own.reason).toContain(EARLY_NOTE); expect(s.raw.pushes.at(-1)!.fill).toEqual({});
    await s.d.stores.research.complete(record.id, { status: "done", data: DATA as never, gate: GATE as never }); dropEarly("L1"); await s.tick(); expect(s.raw.pushes.at(-1)!.fill).toHaveProperty("title", "Founder");
  });
  it("the report lists what we filled and what speaks against it, without asking the CRM", async () => {
    const s = await ready(); await s.research("L1", {}, NO_SIZE); s.lead("L2"); await s.research("L2"); await s.tick(); await leadMirrorSync(s.d);
    const get = vi.spyOn(s.raw, "getLead"), list = vi.spyOn(s.raw, "listLeads"); const r = await filledReport(s.d); expect(get).not.toHaveBeenCalled(); expect(list).not.toHaveBeenCalled();
    expect(r.items.map((x) => [x.id, Object.keys(x.problems)])).toEqual([["L1", ["title", "linkedinUrl", "employeeCount"]], ["L2", []]]); expect(r.items[0]).toMatchObject({ lookups: [{ name: "Vikram Rao", domain: "bigtelecom.example" }] });
    const first = await filledReport(s.d, "", 1); expect(first.next).toBe("L1"); expect((await filledReport(s.d, first.next!, 5)).items.map((x) => x.id)).toEqual(["L2"]);
  });
  it("takes back only our own values, once, never fills them again, and it is no contact with the lead", async () => {
    const s = await ready(); s.lead("L2", { title: "Theirs" }); const rid = await s.research("L1", {}, NO_SIZE); await s.research("L2"); await s.tick(); const before = (await s.d.crm.getLead("L1"))!.lastActivityAt;
    expect(await takeBack(s.d, "L1", ["title", "annualRevenue"], { by: "me", dryRun: true })).toMatchObject({ status: "cleared", cleared: ["title"], wrote: { title: "Services Manager" } }); expect(s.raw.clears).toEqual([]);
    expect(await takeBack(s.d, "L2", ["title"], { by: "me" })).toMatchObject({ status: "not_ours" });
    s.raw.addLead({ ...(await s.raw.getLead("L1"))!, employeeCount: 40 } as never); // a person corrected it
    expect(await takeBack(s.d, "L1", ["title", "employeeCount"], { by: "me" })).toMatchObject({ status: "cleared", cleared: ["title"], kept: { employeeCount: 40 } });
    expect(await s.raw.getLead("L1")).toMatchObject({ employeeCount: 40, linkedinUrl: "https://www.linkedin.com/in/other-man" }); expect((await s.raw.getLead("L1"))!.title).toBeUndefined();
    expect((await s.d.crm.getLead("L1"))!.lastActivityAt).toBe(before);
    await s.d.stores.research.setData(rid, { ...DATA, confidence: "low" } as never); await s.tick(); expect(s.raw.pushes.at(-1)!.id).toBe("L1"); expect((await s.raw.getLead("L1"))!.title).toBeUndefined();
    expect((await s.d.stores.audit.forRecord({ type: "lead", id: "L1" })).find((x) => x.action === "lead.crm_fill_taken_back")).toMatchObject({ actorId: "me", fields: { title: { before: "Services Manager", after: null } } });
    expect(await takeBack(s.d, "L1", ["title"], { by: "me" })).toMatchObject({ status: "not_ours" }); expect((await filledReport(s.d)).items.find((x) => x.id === "L1")).toMatchObject({ takenBack: ["title"] }); expect(s.raw.clears.length).toBe(1);
  });
  it("found in review: a lost answer is done again and booked, also when it had landed or sending is off", async () => {
    const s = await ready(); await s.research("L1", {}, NO_SIZE); await s.tick(); const real = s.raw.clearLeadFill.bind(s.raw);
    s.raw.clearLeadFill = async (...a) => { await real(...a); throw new Error("timeout"); }; await expect(takeBack(s.d, "L1", ["title"], { by: "me" })).rejects.toThrow("timeout"); s.raw.clearLeadFill = real;
    await savePushConfig(s.d, { mode: "off", testIds: [], load: false, workflows: false }, "me"); s.t.clock.advance(86_400_000);
    expect(await takeBack(s.d, "L1", ["title"], { by: "me" })).toMatchObject({ status: "nothing" }); expect((await filledReport(s.d)).items[0]).toMatchObject({ takenBack: ["title"] });
    expect((await s.d.stores.audit.forRecord({ type: "lead", id: "L1" })).filter((x) => x.action === "lead.crm_fill_taken_back").length).toBe(1);
    s.raw.addLead({ ...(await s.raw.getLead("L1"))!, title: "Services Manager" } as never); expect(await takeBack(s.d, "L1", ["title"], { by: "me" })).toMatchObject({ status: "not_ours" }); expect((await s.raw.getLead("L1"))!.title).toBe("Services Manager"); // typed by a person later
  });
  it("found in review: a failed read of the take-back list stops before the CRM is written", async () => {
    const s = await ready(); await s.research("L1", {}, NO_SIZE); await s.tick(); await s.d.stores.kv.set("crmpush:taken-back", JSON.stringify({ L9: ["title"] })); const get = s.d.stores.kv.get.bind(s.d.stores.kv);
    s.d.stores.kv.get = async (k) => { if (k === "crmpush:taken-back") throw new Error("db"); return get(k); }; await expect(takeBack(s.d, "L1", ["title"], { by: "me" })).rejects.toThrow("db"); expect(s.raw.clears).toEqual([]);
    s.d.stores.kv.get = get; await takeBack(s.d, "L1", ["title"], { by: "me" }); expect(JSON.parse((await get("crmpush:taken-back"))!)).toEqual({ L9: ["title"], L1: ["title"] });
  });
  it("found in review: a fill that never landed is not booked as ours when the stricter rules drop it", async () => {
    const s = await ready(); await s.research("L1", {}, NO_SIZE); const real = s.raw.pushLeadData.bind(s.raw);
    s.raw.pushLeadData = async (_i, _o, f, o) => { await o!.beforeWrite!({ fill: f, now: { title: null, linkedinUrl: null, employeeCount: null } }); throw new Error("timeout"); }; await s.tick(); expect((await s.d.stores.crmPush!.get(["L1"]))[0]!.filling).toHaveProperty("title");
    s.raw.pushLeadData = real; await saveStrictFill(s.d, true, "me"); s.t.clock.advance(600_000); await s.tick(); expect(s.raw.pushes.length).toBe(1); expect((await s.d.stores.crmPush!.get(["L1"]))[0]!.filled).toEqual({});
  });
  it("found in review: a LinkedIn link typed by hand is no problem in the report; the preview shows what is really sent", async () => {
    const s = await ready(); await s.d.stores.kv.set("lead:linkedin:L1", JSON.stringify({ url: "https://www.linkedin.com/in/other-man" })); await s.research("L1", {}, NO_SIZE); await s.tick(); await leadMirrorSync(s.d);
    expect(Object.keys((await filledReport(s.d)).items[0]!.problems)).toEqual(["title", "employeeCount"]); await saveStrictFill(s.d, true, "me");
    expect((await previewPush(s.d, ["L1"])).leads[0]!.fill).toEqual({ linkedinUrl: "https://www.linkedin.com/in/other-man" });
  });
  it("a refused take-back leaves everything as it was; a lost answer stays known as ours", async () => {
    const s = await ready(); await s.research("L1", {}, NO_SIZE); await s.tick(); const row = (await s.d.stores.crmPush!.get(["L1"]))[0]!;
    const real = s.raw.clearLeadFill.bind(s.raw); s.raw.clearLeadFill = async (_id, _w, o) => { await o?.beforeWrite?.({}); return { status: "busy", cleared: [], kept: {} }; };
    expect((await takeBack(s.d, "L1", ["title"], { by: "me" })).status).toBe("busy"); expect((await s.d.stores.crmPush!.get(["L1"]))[0]).toEqual(row);
    s.raw.clearLeadFill = async (...a) => { await real(...a); throw new Error("timeout"); }; await expect(takeBack(s.d, "L1", ["title"], { by: "me" })).rejects.toThrow("timeout");
    expect((await s.d.crm.getLead("L1"))!.lastActivityAt).toBe("2026-12-10T05:00:00.000Z"); expect((await s.d.stores.crmPush!.get(["L1"]))[0]!.startedAt).toBeTruthy();
  });
});
it("text is cut at whole lines", () => { const t = fit(Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n"), 2000)!; expect(t.length).toBeLessThanOrEqual(2000); expect(t.endsWith("(more in Sales OS)")).toBe(true); expect(fit("  ", 10)).toBeNull(); expect(fit("x".repeat(3000), 2000)!.length).toBeLessThanOrEqual(2000); });
