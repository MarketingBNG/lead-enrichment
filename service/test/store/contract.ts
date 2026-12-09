/** Shared Stores contract: run against every Stores implementation. */
import { beforeEach, describe, expect, it } from "vitest";
import type { Stores } from "../../src/ports/index.js";
import type { EventEnvelope } from "../../src/schemas/events.js";
import { fixedClock, type FixedClock } from "../../src/util/clock.js";

export interface StoreHarness { stores: Stores; clock: FixedClock }
export type MakeStores = (clock: FixedClock) => Promise<Stores>;

const T0 = "2026-01-01T10:00:00.000Z";

function env(id: string, over: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    event_id: id, event_type: "lead.enriched", occurred_at: "2026-01-01T09:00:00+00:00", source: "apollo",
    object_type: "lead", object_id: "L1", idempotency_key: `k-${id}`, payload_version: "1.0", data: { a: 1, n: { b: [1, 2] } },
    ...over,
  };
}
const reviewInput = (key: string, over: Record<string, unknown> = {}) => ({
  kind: "outreach_draft" as const, record: { type: "lead" as const, id: "L1" }, title: "Draft", payload: { body: "hi" },
  idempotencyKey: key, ...over,
});

export function storeContract(name: string, make: MakeStores): void {
  describe(`Stores contract: ${name}`, () => {
    let s: Stores;
    let clock: FixedClock;
    beforeEach(async () => {
      clock = fixedClock(T0);
      s = await make(clock);
    });

    describe("events", () => {
      it("claim is atomic and returns false on duplicate; release frees it", async () => {
        const results = await Promise.all(Array.from({ length: 5 }, () => s.events.claim("key1", "e1")));
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await s.events.claim("key1", "e2")).toBe(false);
        await s.events.release("key1");
        expect(await s.events.claim("key1", "e3")).toBe(true);
      });

      it("record, get, setStatus, incrementAttempts round-trip with ISO strings", async () => {
        await s.events.record(env("e1"), "received");
        clock.advance(1000);
        await s.events.setStatus("e1", "failed", "boom");
        expect(await s.events.incrementAttempts("e1")).toBe(1);
        expect(await s.events.incrementAttempts("e1")).toBe(2);
        await s.events.setStatus("e1", "processing");
        const got = await s.events.get("e1");
        expect(got).toEqual({
          ...env("e1"), occurred_at: "2026-01-01T09:00:00.000Z", status: "processing", attempts: 2,
          lastError: "boom", updatedAt: "2026-01-01T10:00:01.000Z",
        });
        expect(await s.events.get("missing")).toBeNull();
        await expect(s.events.incrementAttempts("missing")).rejects.toThrow();
      });

      it("record on an existing event updates status only", async () => {
        await s.events.record(env("e1"), "received");
        await s.events.incrementAttempts("e1");
        await s.events.record(env("e1", { data: { changed: true } }), "done");
        const got = await s.events.get("e1");
        expect(got?.status).toBe("done");
        expect(got?.attempts).toBe(1);
        expect(got?.data).toEqual({ a: 1, n: { b: [1, 2] } });
      });

      it("list filters by status/type, oldest first, honours limit", async () => {
        await s.events.record(env("e1"), "done");
        await s.events.record(env("e2", { event_type: "call.completed" }), "done");
        await s.events.record(env("e3"), "failed");
        await s.events.record(env("e4"), "done");
        expect((await s.events.list({ status: "done" })).map((e) => e.event_id)).toEqual(["e1", "e2", "e4"]);
        expect((await s.events.list({ type: "lead.enriched", status: "done" })).map((e) => e.event_id)).toEqual(["e1", "e4"]);
        expect((await s.events.list({ limit: 2 })).map((e) => e.event_id)).toEqual(["e1", "e2"]);
      });
    });

    describe("deadLetters", () => {
      it("add/get/list newest first/markReplayed/count", async () => {
        const a = await s.deadLetters.add(env("e1"), "bad");
        clock.advance(10);
        const b = await s.deadLetters.add(env("e2"), "worse");
        expect(a).toMatchObject({ eventId: "e1", reason: "bad", createdAt: T0, event: env("e1") });
        expect(a.replayedAt).toBeUndefined();
        expect(await s.deadLetters.count()).toBe(2);
        expect((await s.deadLetters.list()).map((d) => d.id)).toEqual([b.id, a.id]);
        expect((await s.deadLetters.list(1)).map((d) => d.id)).toEqual([b.id]);
        clock.advance(10);
        await s.deadLetters.markReplayed(a.id);
        expect((await s.deadLetters.get(a.id))?.replayedAt).toBe("2026-01-01T10:00:00.020Z");
        expect(await s.deadLetters.get("nope")).toBeNull();
      });

      it("markReplayed is a compare-and-set; clearReplayed makes it replayable again", async () => {
        const a = await s.deadLetters.add(env("e3"), "bad");
        expect(await s.deadLetters.markReplayed(a.id)).toBe(true);
        expect(await s.deadLetters.markReplayed(a.id)).toBe(false);
        await s.deadLetters.clearReplayed(a.id);
        expect((await s.deadLetters.get(a.id))?.replayedAt).toBeUndefined();
        expect(await s.deadLetters.markReplayed(a.id)).toBe(true);
      });
    });

    describe("audit", () => {
      const entry = (id: string, action: string) => ({
        record: { type: "lead" as const, id }, action, fields: { status: { before: "New", after: "Contacted" } },
        source: "test", workflowVersion: "1", actorType: "system" as const, actorId: "sys", reason: "because",
      });
      it("append returns id + at; forRecord filters, newest first, limit", async () => {
        const a = await s.audit.append(entry("L1", "a1"));
        clock.advance(5);
        await s.audit.append(entry("L2", "x"));
        const c = await s.audit.append(entry("L1", "a2"));
        expect(a).toEqual({ ...entry("L1", "a1"), id: a.id, at: T0 });
        const list = await s.audit.forRecord({ type: "lead", id: "L1" });
        expect(list.map((e) => e.action)).toEqual(["a2", "a1"]);
        expect(list[0]).toEqual(c);
        expect(await s.audit.forRecord({ type: "lead", id: "L1" }, 1)).toHaveLength(1);
        expect(await s.audit.forRecord({ type: "opportunity", id: "L1" })).toEqual([]);
      });
    });

    describe("reviews", () => {
      it("create is idempotent on idempotencyKey and returns the existing item", async () => {
        const a = await s.reviews.create(reviewInput("k1", { assigneeId: "u1" }));
        clock.advance(1000);
        const b = await s.reviews.create(reviewInput("k1", { title: "Other" }));
        expect(b).toEqual(a);
        expect(a).toEqual({ ...reviewInput("k1", { assigneeId: "u1" }), id: a.id, status: "pending", createdAt: T0 });
        expect(await s.reviews.list({})).toHaveLength(1);
      });

      it("decide is compare-and-set from pending", async () => {
        const a = await s.reviews.create(reviewInput("k1"));
        clock.advance(60_000);
        const [d1, d2] = await Promise.all([
          s.reviews.decide(a.id, { status: "approved", by: "u1", note: "ok", edits: { body: "edited" } }),
          s.reviews.decide(a.id, { status: "rejected", by: "u2" }),
        ]);
        const winners = [d1, d2].filter((x) => x !== null);
        expect(winners).toHaveLength(1);
        const got = await s.reviews.get(a.id);
        expect(got).toEqual(winners[0]);
        expect(got?.decidedAt).toBe("2026-01-01T10:01:00.000Z");
        expect(await s.reviews.decide(a.id, { status: "approved", by: "u3" })).toBeNull();
        expect(await s.reviews.decide("missing", { status: "approved", by: "u3" })).toBeNull();

        const b = await s.reviews.create(reviewInput("k2"));
        const db = await s.reviews.decide(b.id, { status: "approved", by: "u1", note: "n", edits: { body: "x" } });
        expect(db).toEqual({ ...b, status: "approved", decidedAt: "2026-01-01T10:01:00.000Z", decidedBy: "u1", decisionNote: "n", edits: { body: "x" } });
      });

      it("supersede only affects pending items", async () => {
        const a = await s.reviews.create(reviewInput("k1"));
        const b = await s.reviews.create(reviewInput("k2"));
        await s.reviews.decide(b.id, { status: "approved", by: "u" });
        await s.reviews.supersede(a.id);
        await s.reviews.supersede(b.id);
        expect((await s.reviews.get(a.id))?.status).toBe("superseded");
        expect((await s.reviews.get(b.id))?.status).toBe("approved");
        expect(await s.reviews.decide(a.id, { status: "approved", by: "u" })).toBeNull();
      });

      it("list filters by kind/status/assignee, oldest first, limit", async () => {
        const a = await s.reviews.create(reviewInput("k1", { assigneeId: "u1" }));
        const b = await s.reviews.create(reviewInput("k2", { kind: "handover", assigneeId: "u1" }));
        const c = await s.reviews.create(reviewInput("k3", { assigneeId: "u2" }));
        await s.reviews.decide(c.id, { status: "rejected", by: "u" });
        expect((await s.reviews.list({})).map((r) => r.id)).toEqual([a.id, b.id, c.id]);
        expect((await s.reviews.list({ assigneeId: "u1" })).map((r) => r.id)).toEqual([a.id, b.id]);
        expect((await s.reviews.list({ kind: "outreach_draft", status: "pending" })).map((r) => r.id)).toEqual([a.id]);
        expect((await s.reviews.list({ limit: 1 })).map((r) => r.id)).toEqual([a.id]);
        expect(await s.reviews.get("missing")).toBeNull();
      });
    });

    describe("sends: final state and listing", () => {
      it("finish never leaves 'sent'; listByState filters by state and age, newest first", async () => {
        const a = (await s.sends.begin("rev_s1")).attempt;
        await s.sends.finish(a.id, "sent", { messageId: "m1" });
        await s.sends.finish(a.id, "failed_before_send", { error: "late" });
        expect(await s.sends.byApproval("rev_s1")).toMatchObject({ state: "sent", messageId: "m1" });
        clock.advance(1000);
        const b = (await s.sends.begin("rev_s2")).attempt;
        clock.advance(1000);
        const c = (await s.sends.begin("rev_s3")).attempt;
        expect((await s.sends.listByState("attempting")).map((x) => x.id)).toEqual([c.id, b.id]);
        expect((await s.sends.listByState("attempting", c.updatedAt)).map((x) => x.id)).toEqual([b.id]);
        expect((await s.sends.listByState("sent")).map((x) => x.id)).toEqual([a.id]);
      });
    });

    describe("sends", () => {
      it("begin creates once per approvalId; finish records outcome", async () => {
        const results = await Promise.all([s.sends.begin("rev_1"), s.sends.begin("rev_1"), s.sends.begin("rev_1")]);
        expect(results.filter((r) => r.isNew)).toHaveLength(1);
        const first = results.find((r) => r.isNew)!.attempt;
        expect(first).toEqual({ id: first.id, approvalId: "rev_1", state: "attempting", createdAt: T0, updatedAt: T0 });
        for (const r of results) expect(r.attempt.id).toBe(first.id);
        clock.advance(500);
        await s.sends.finish(first.id, "sent", { messageId: "m1" });
        const again = await s.sends.begin("rev_1");
        expect(again.isNew).toBe(false);
        expect(again.attempt).toEqual({ ...first, state: "sent", messageId: "m1", updatedAt: "2026-01-01T10:00:00.500Z" });
        expect(await s.sends.byApproval("rev_1")).toEqual(again.attempt);
        expect(await s.sends.byApproval("nope")).toBeNull();
        const other = await s.sends.begin("rev_2");
        await s.sends.finish(other.attempt.id, "unknown", { error: "timeout" });
        expect(await s.sends.byApproval("rev_2")).toMatchObject({ state: "unknown", error: "timeout" });
      });
    });

    describe("conversations", () => {
      it("upsert is keyed by providerRef and keeps the original id/createdAt", async () => {
        const a = await s.conversations.upsert({
          id: "conv_1", providerRef: "ff_1", meetingTime: "2026-01-01T08:00:00Z", linked: { type: "opportunity", id: "O1" },
          transcriptUrl: "https://x", summary: "s1", extraction: { facts: [1] },
        });
        expect(a).toEqual({
          id: "conv_1", providerRef: "ff_1", meetingTime: "2026-01-01T08:00:00.000Z", linked: { type: "opportunity", id: "O1" },
          transcriptUrl: "https://x", summary: "s1", extraction: { facts: [1] }, createdAt: T0,
        });
        clock.advance(1000);
        const b = await s.conversations.upsert({
          id: "conv_2", providerRef: "ff_1", meetingTime: "2026-01-01T08:00:00Z", linked: null, summary: "s2", extraction: null,
        });
        expect(b).toEqual({ id: "conv_1", providerRef: "ff_1", meetingTime: "2026-01-01T08:00:00.000Z", linked: null, summary: "s2", extraction: null, createdAt: T0 });
        expect(await s.conversations.byProviderRef("ff_1")).toEqual(b);
        expect(await s.conversations.byProviderRef("none")).toBeNull();
      });
    });

    describe("kv", () => {
      it("get/set overwrite", async () => {
        expect(await s.kv.get("a")).toBeNull();
        await s.kv.set("a", "1");
        await s.kv.set("a", "2");
        expect(await s.kv.get("a")).toBe("2");
      });
    });

    describe("overlay", () => {
      const ref = { type: "lead" as const, id: "L1" };
      it("records: local create, shallow patch merge, listing oldest first", async () => {
        const o = s.overlay!;
        expect(await o.getRecord("lead", "Z1")).toBeNull();
        await o.patch("lead", "Z1", { status: "contacted", industry: "SaaS" });
        const p = await o.patch("lead", "Z1", { status: "engaged", skip: undefined });
        expect(p).toMatchObject({ type: "lead", id: "Z1", local: false, data: {}, patch: { status: "engaged", industry: "SaaS" } });
        expect(p.patch).not.toHaveProperty("skip");
        await o.putLocal("lead", "local_1", { id: "local_1", lastName: "Doe" });
        expect((await o.getRecord("lead", "local_1"))).toMatchObject({ local: true, data: { lastName: "Doe" }, patch: {} });
        expect((await o.listRecords("lead")).map((r) => r.id)).toEqual(["Z1", "local_1"]);
        expect(await o.listRecords("opportunity")).toEqual([]);
      });
      it("records: unpatch removes keys only (other keys and other records stay; a missing row or key is fine)", async () => {
        const o = s.overlay!;
        await o.patch("lead", "Z1", { status: "contacted", legacyStatus: "Follow-up", industry: "SaaS", _localStatus: { to: "Follow-up" } });
        await o.patch("lead", "Z2", { status: "engaged" });
        await o.unpatch("lead", "Z1", ["status", "_localStatus", "never_set"]);
        expect((await o.getRecord("lead", "Z1"))!.patch).toEqual({ legacyStatus: "Follow-up", industry: "SaaS" });
        expect((await o.getRecord("lead", "Z2"))!.patch).toEqual({ status: "engaged" });
        await o.unpatch("lead", "missing", ["status"]);
        await o.unpatch("lead", "Z1", []);
        expect(await o.getRecord("lead", "missing")).toBeNull();
      });
      it("tasks: open/done, Zoho done markers, completedTaskIds", async () => {
        const o = s.overlay!;
        await o.addTask({ id: "local_t1", type: "call", subject: "Call", dueAt: "2026-01-02T10:00:00.000Z", ownerId: "u", status: "open", source: "system", linked: ref });
        expect((await o.tasksFor(ref)).map((t) => t.status)).toEqual(["open"]);
        await o.completeTask("local_t1", ref);
        await o.completeTask("zoho_t9", ref);
        expect((await o.tasksFor(ref)).map((t) => [t.id, t.status])).toEqual([["local_t1", "done"]]);
        expect((await o.getTask("local_t1"))!.completedAt).toBe(T0);
        expect(await o.getTask("zoho_t9")).toBeNull();
        expect(await o.completedTaskIds(["zoho_t9", "local_t1", "other"])).toEqual(["zoho_t9", "local_t1"]);
        expect(await o.completedTaskIds([])).toEqual([]);
      });
      it("notes, activities newest first, conversations idempotent on providerRef", async () => {
        const o = s.overlay!;
        await o.addNote({ id: "n1", linked: ref, title: "t", body: "b" });
        expect((await o.notesFor(ref)).map((n) => n.id)).toEqual(["n1"]);
        await o.addActivity({ id: "a1", type: "email", timestamp: "2026-01-01T09:00:00+00:00", linked: ref });
        await o.addActivity({ id: "a2", type: "call", timestamp: "2026-01-01T11:00:00.000Z", linked: ref });
        expect((await o.activitiesFor(ref, 10)).map((a) => a.id)).toEqual(["a2", "a1"]);
        expect((await o.activitiesFor(ref, 1)).map((a) => a.id)).toEqual(["a2"]);
        expect((await o.activitiesFor(ref, 10))[1]!.timestamp).toBe("2026-01-01T09:00:00.000Z");
        const c1 = await o.upsertConversation({ id: "c1", providerRef: "ff", meetingTime: "2026-01-01T09:00:00Z", summary: "a", confidence: "high" });
        const c2 = await o.upsertConversation({ id: "c2", providerRef: "ff", meetingTime: "2026-01-01T09:00:00Z", summary: "b", confidence: "low" });
        expect(c1.id).toBe("c1");
        expect(c2).toMatchObject({ id: "c1", summary: "b" });
        expect((await o.conversationByProviderRef("ff"))).toMatchObject({ id: "c1", summary: "b" });
        expect(await o.conversationByProviderRef("nope")).toBeNull();
      });
    });

    describe("research", () => {
      it("sampleDone returns only completed research with data since the cutoff", async () => {

        const b9 = { zohoLeadId: "L9", reason: "new" as const, day: "2026-01-01" };
        const a = await s.research.create({ ...b9, requestKey: "rk-a", status: "requested" });
        await s.research.complete(a.record.id, { status: "done", data: { company: { found: true, summary: "s", industry: null, employeeRange: "unknown", hqCountry: null, usPresence: "unknown", indiaPresence: "unknown", crossBorderEvidence: [], website: null, signals: [], publiclyListed: false }, poc: { decisionMaker: "unknown", confirmedTitle: null, reasoning: "", linkedinFound: false }, sources: [], confidence: "low" } });
        await s.research.create({ ...b9, requestKey: "rk-b", status: "requested" });
        const got = await s.research.sampleDone("2000-01-01T00:00:00Z", 10);
        expect(got.map((r) => r.id)).toEqual([a.record.id]);
        expect(await s.research.sampleDone("2999-01-01T00:00:00Z", 10)).toEqual([]);
      });

      const gate = { outcome: "hold" as const, reasons: ["not_decision_maker"], dm: "not_decision_maker" as const, dmSource: "title" as const,
        preScore: 20, priority: "P3" as const, matchedSignals: [], failedGates: [], basis: "tier0" as const, evaluatedAt: T0, gateVersion: "t" };
      const base = { zohoLeadId: "L1", reason: "new" as const, day: "2026-01-01" };

      it("create is idempotent on requestKey; skipped rows are complete with their gate", async () => {
        const a = await s.research.create({ ...base, requestKey: "research:L1:2026-01-01", status: "skipped", gate });
        const b = await s.research.create({ ...base, requestKey: "research:L1:2026-01-01", status: "requested" });
        expect(a.created).toBe(true);
        expect(b).toMatchObject({ created: false, record: { id: a.record.id, status: "skipped" } });
        expect(a.record).toMatchObject({ status: "skipped", gate, completedAt: T0, requestedAt: T0 });
        expect(await s.research.byRequestKey("research:L1:2026-01-01")).toEqual(a.record);
        expect(await s.research.byRequestKey("nope")).toBeNull();
      });

      it("markDispatched and complete are compare-and-set", async () => {
        const { record } = await s.research.create({ ...base, requestKey: "k1", status: "requested", requestedBy: "rep_1" });
        expect(await s.research.markDispatched(record.id)).toBe(true);
        expect(await s.research.markDispatched(record.id)).toBe(false);
        await s.research.clearDispatched(record.id);
        expect(await s.research.markDispatched(record.id)).toBe(true);
        clock.advance(1000);
        const usage = { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, webSearches: 2, requests: 1, model: "m" };
        const done = await s.research.complete(record.id, { status: "done", gate, usage, model: "m", promptVersion: "v1" });
        expect(done).toMatchObject({ status: "done", gate, usage, model: "m", promptVersion: "v1", requestedBy: "rep_1", completedAt: "2026-01-01T10:00:01.000Z" });
        expect(await s.research.complete(record.id, { status: "failed", error: "x" })).toBeNull();
        expect(await s.research.markDispatched(record.id)).toBe(false);
      });

      it("forLead / forLeads newest first; countByStatus", async () => {
        await s.research.create({ ...base, requestKey: "a", status: "skipped", gate });
        clock.advance(1000);
        const r2 = await s.research.create({ ...base, requestKey: "b", status: "requested" });
        await s.research.create({ ...base, zohoLeadId: "L2", requestKey: "c", status: "requested" });
        expect((await s.research.forLead("L1")).map((r) => r.requestKey)).toEqual(["b", "a"]);
        expect((await s.research.forLead("L1", 1)).map((r) => r.id)).toEqual([r2.record.id]);
        const many = await s.research.forLeads(["L1", "L2", "L3"]);
        expect(Object.keys(many).sort()).toEqual(["L1", "L2"]);
        expect(await s.research.forLeads([])).toEqual({});
        expect(await s.research.countByStatus()).toEqual({ requested: 2, done: 0, failed: 0, skipped: 1 });
      });

      it("setFeedback merges per part, clears with null; feedbackStats counts", async () => {
        const a = (await s.research.create({ ...base, requestKey: "fa", status: "requested" })).record;
        const b = (await s.research.create({ ...base, zohoLeadId: "L2", requestKey: "fb", status: "requested" })).record;
        const e = (verdict: "correct" | "wrong") => ({ verdict, by: "rep_1", at: "2026-01-01T10:00:00.000Z" });
        await s.research.setFeedback(a.id, "poc", e("correct"));
        expect((await s.research.setFeedback(a.id, "triggers", { ...e("wrong"), note: "old news" }))?.feedback).toEqual({ poc: e("correct"), triggers: { ...e("wrong"), note: "old news" } });
        await s.research.setFeedback(b.id, "poc", e("wrong"));
        await s.research.setFeedback(b.id, "poc", e("correct"));
        const st = await s.research.feedbackStats();
        expect(st.poc).toEqual({ correct: 2, wrong: 0 });
        expect(st.triggers).toEqual({ correct: 0, wrong: 1 });
        expect(await s.research.wrongFeedback("2025-12-31T00:00:00.000Z", 10)).toEqual([{ researchId: a.id, zohoLeadId: "L1", part: "triggers", entry: { ...e("wrong"), note: "old news" } }]);
        expect(await s.research.wrongFeedback("2026-01-02T00:00:00.000Z", 10)).toEqual([]); // older than the window
        await s.research.setFeedback(b.id, "company", { verdict: "wrong", by: "rep_2", byName: "Ravi", at: "2026-01-03T10:00:00.000Z" });
        expect((await s.research.wrongFeedback("2025-12-31T00:00:00.000Z", 10)).map((x) => [x.zohoLeadId, x.part, x.entry.byName])).toEqual([["L2", "company", "Ravi"], ["L1", "triggers", undefined]]);
        expect(await s.research.wrongFeedback("2025-12-31T00:00:00.000Z", 1)).toHaveLength(1);
        expect((await s.research.setFeedback(a.id, "triggers", null))?.feedback).toEqual({ poc: e("correct") });
        expect(await s.research.setFeedback("nope", "poc", e("correct"))).toBeNull();
      });
    });

    describe("enrichment credits (research provider and month sums)", () => {
      it("creditsUsedInRange sums per provider within [from, to)", async () => {
        expect(await s.enrichment.reserveCredit("research", "2026-01-01", "new", 5)).toBe(true);
        expect(await s.enrichment.reserveCredit("research", "2026-01-31", "on_demand", 5)).toBe(true);
        expect(await s.enrichment.reserveCredit("research", "2026-02-01", "new", 5)).toBe(true);
        expect(await s.enrichment.reserveCredit("apollo", "2026-01-15", "backfill", 5)).toBe(true);
        const sum = (await s.enrichment.creditsUsedInRange("2026-01-01", "2026-02-01")).sort((a, b) => a.provider.localeCompare(b.provider));
        expect(sum).toEqual([{ provider: "apollo", used: 1 }, { provider: "research", used: 2 }]);
        expect((await s.enrichment.creditsUsed("2026-01-01"))).toEqual([{ provider: "research", bucket: "new", used: 1 }]);
      });
    });
  });
}
