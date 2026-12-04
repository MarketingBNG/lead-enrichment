/** Contract for the lead mirror store and the slim history reads: run against every Stores implementation. */
import { beforeEach, describe, expect, it } from "vitest";
import type { ListedLead, Stores } from "../../src/ports/index.js";
import { fixedClock, type FixedClock } from "../../src/util/clock.js";
import type { MakeStores } from "./contract.js";

const T0 = "2026-01-01T10:00:00.000Z";

export function leadMirrorContract(name: string, make: MakeStores): void {
  describe(`Lead mirror contract: ${name}`, () => {
    let s: Stores;
    beforeEach(async () => {
      const clock: FixedClock = fixedClock(T0);
      s = await make(clock);
    });

    const lead = (id: string, over: Record<string, unknown> = {}): ListedLead => ({
      id, lastName: `Last${id}`, firstName: "First", company: `Co ${id}`, email: `${id.toLowerCase()}@x.com`, source: "legacy", status: null,
      salesOsManaged: false, converted: false, consent: { emailOptOut: false, whatsappConsent: false },
      createdAt: "2026-01-01T00:00:00.000Z", modifiedAt: "2026-01-02T00:00:00.000Z", ...over,
    }) as ListedLead;
    const ids = async (o: Record<string, unknown> = {}) => (await s.leadMirror!.query({ limit: 100, ...o } as never)).items.map((l) => l.id);
    const seed = async () => {
      await s.leadMirror!.upsertMany([
        lead("A", { createdAt: "2026-01-01T00:00:00.000Z", rawStatus: "Untouched Lead", ownerId: "u1" }),
        lead("B", { createdAt: "2026-01-02T00:00:00.000Z", rawStatus: "Not Reachable", ownerId: "u2", modifiedAt: "2026-01-09T00:00:00.000Z" }),
        lead("C", { createdAt: "2026-01-03T00:00:00.000Z", ownerId: "u1", converted: true, company: "Acme Ltd" }),
        lead("D", { createdAt: "2026-01-03T00:00:00.000Z", rawStatus: "Dead Lead", firstName: "Zed", lastName: "Quinn" }),
      ], T0);
    };

    it("round-trips leads exactly and lists newest first (id breaks ties), oldest first, with an offset cursor", async () => {
      await seed();
      expect(await ids()).toEqual(["D", "C", "B", "A"]);
      expect(await ids({ order: "created_asc" })).toEqual(["A", "B", "C", "D"]);
      const p1 = await s.leadMirror!.query({ limit: 3 });
      expect(p1.nextCursor).toBe("3");
      const p2 = await s.leadMirror!.query({ limit: 3, cursor: p1.nextCursor });
      expect(p2.items.map((l) => l.id)).toEqual(["A"]);
      expect(p2.nextCursor).toBeNull();
      expect((await s.leadMirror!.query({ limit: 5, ids: ["B"] })).items[0])
        .toEqual(lead("B", { createdAt: "2026-01-02T00:00:00.000Z", rawStatus: "Not Reachable", ownerId: "u2", modifiedAt: "2026-01-09T00:00:00.000Z" }));
      expect(await s.leadMirror!.count()).toBe(4);
    });

    it("filters like CrmPort.listLeads: status, include/exclude (no status passes), converted, owner, ids, dates, modified", async () => {
      await seed();
      expect(await ids({ status: "Not Reachable" })).toEqual(["B"]);
      expect((await ids({ excludeStatuses: ["Dead Lead", "Not Reachable"] })).sort()).toEqual(["A", "C"]);
      expect((await ids({ includeStatuses: ["Untouched Lead"] })).sort()).toEqual(["A", "C"]);
      expect((await ids({ excludeConverted: true })).sort()).toEqual(["A", "B", "D"]);
      expect(await ids({ onlyConverted: true })).toEqual(["C"]);
      expect(await s.leadMirror!.countConverted()).toBe(1);
      expect((await ids({ ownerId: "u1" })).sort()).toEqual(["A", "C"]);
      expect((await ids({ ids: ["A", "D", "nope"] })).sort()).toEqual(["A", "D"]);
      expect(await ids({ ids: [] })).toEqual([]);
      expect(await ids({ createdAfter: "2026-01-01T00:00:00.000Z", createdBefore: "2026-01-03T00:00:00.000Z" })).toEqual(["B"]);
      expect(await ids({ modifiedAfter: "2026-01-02T00:00:00.000Z", order: "modified_asc" })).toEqual(["B"]);
      expect(await ids({ order: "modified_asc" })).toEqual(["A", "C", "D", "B"]);
    });

    it("search: case-insensitive substring of last name, first name, company or email; each word may match a different field", async () => {
      await seed();
      expect(await ids({ search: "ACME" })).toEqual(["C"]);
      expect(await ids({ search: "quinn" })).toEqual(["D"]);
      expect(await ids({ search: "zed" })).toEqual(["D"]);
      expect(await ids({ search: "a@x.com" })).toEqual(["A"]);
      expect((await ids({ search: "first" })).sort()).toEqual(["A", "B", "C"]);
      expect(await ids({ search: "Zed Quinn" })).toEqual(["D"]); // full name: first + last name
      expect(await ids({ search: "Zed nobody" })).toEqual([]); // every word must match
      expect((await ids({ search: "%" })).length).toBe(4); // blank after stripping the wildcards = no search
      expect(await ids({ search: "a_b" })).toEqual(["B"]); // "_" is not a wildcard: words "a" and "b"
    });

    it("omit drops the given keys from each lead", async () => {
      await s.leadMirror!.upsertMany([lead("A", { description: "long form answers" })], T0);
      const got = (await s.leadMirror!.query({ limit: 5, omit: ["description"] })).items[0] as unknown as Record<string, unknown>;
      expect(got.description).toBeUndefined();
      expect(got.company).toBe("Co A");
    });

    it("setStatus changes only the status (column and stored value); null clears it; unknown ids are skipped", async () => {
      await s.leadMirror!.upsertMany([lead("S1", { rawStatus: "Untouched Lead", ownerId: "u1", followUpAt: "2026-02-01" }), lead("S2", { rawStatus: "Untouched Lead" })], T0);
      expect(await s.leadMirror!.setStatus(["S1", "nope"], "Follow-up")).toBe(1);
      const got = (await s.leadMirror!.query({ ids: ["S1"], limit: 1 })).items[0]!;
      expect(got).toMatchObject({ rawStatus: "Follow-up", ownerId: "u1", followUpAt: "2026-02-01", modifiedAt: "2026-01-02T00:00:00.000Z" });
      expect(await ids({ status: "Follow-up" })).toEqual(["S1"]);
      expect(await ids({ status: "Untouched Lead" })).toEqual(["S2"]);
      await s.leadMirror!.setStatus(["S1"], null);
      expect((await s.leadMirror!.query({ ids: ["S1"], limit: 1 })).items[0]!.rawStatus).toBeUndefined();
      expect(await ids({ status: "-" })).toEqual(["S1"]);
      expect(await s.leadMirror!.setStatus([], "X")).toBe(0);
    });

    it("upsert is idempotent and an older read never overwrites a newer one; syncedAt is kept either way", async () => {
      await s.leadMirror!.upsertMany([lead("A", { company: "new", modifiedAt: "2026-02-01T00:00:00.000Z" })], "2026-01-01T10:00:00.000Z");
      await s.leadMirror!.upsertMany([lead("A", { company: "new", modifiedAt: "2026-02-01T00:00:00.000Z" })], "2026-01-01T10:00:00.000Z");
      await s.leadMirror!.upsertMany([lead("A", { company: "OLD", modifiedAt: "2026-01-15T00:00:00.000Z" })], "2026-01-01T11:00:00.000Z");
      expect((await s.leadMirror!.query({ limit: 5 })).items.map((l) => l.company)).toEqual(["new"]);
      expect(await s.leadMirror!.count()).toBe(1);
      // the stale read still counted as "seen": a full pass that started before it does not remove the row
      expect(await s.leadMirror!.countStale("2026-01-01T10:30:00.000Z")).toBe(0);
      await s.leadMirror!.upsertMany([lead("A", { company: "newer", modifiedAt: "2026-03-01T00:00:00.000Z" })], "2026-01-01T12:00:00.000Z");
      expect((await s.leadMirror!.query({ limit: 5 })).items.map((l) => l.company)).toEqual(["newer"]);
      // the same id twice in one call: the later entry wins, nothing throws
      await s.leadMirror!.upsertMany([lead("Z", { company: "one" }), lead("Z", { company: "two" })], T0);
      expect((await s.leadMirror!.query({ limit: 5, ids: ["Z"] })).items.map((l) => l.company)).toEqual(["two"]);
    });

    it("staleIds / deleteStaleIds remove only the given rows that no sync touched since the given time", async () => {
      await s.leadMirror!.upsertMany([lead("A"), lead("B"), lead("C"), lead("D")], "2026-01-01T10:00:00.000Z");
      await s.leadMirror!.upsertMany([lead("B")], "2026-01-01T12:00:00.000Z");
      expect(await s.leadMirror!.countStale("2026-01-01T11:00:00.000Z")).toBe(3);
      expect(await s.leadMirror!.staleIds("2026-01-01T11:00:00.000Z", 10)).toEqual(["A", "C", "D"]);
      expect(await s.leadMirror!.staleIds("2026-01-01T11:00:00.000Z", 2)).toEqual(["A", "C"]);
      expect(await s.leadMirror!.deleteStaleIds([], "2026-01-01T11:00:00.000Z")).toBe(0);
      // B was refreshed after the cut-off (kept even when asked for); D was not asked for; "nope" does not exist
      expect(await s.leadMirror!.deleteStaleIds(["A", "B", "C", "nope"], "2026-01-01T11:00:00.000Z")).toBe(2);
      expect((await ids()).sort()).toEqual(["B", "D"]);
    });

    it("a lead without a Created_Time sorts as the largest value (newest first lists it first, oldest first last), like Postgres' default", async () => {
      await s.leadMirror!.upsertMany([lead("A", { createdAt: "2026-01-01T00:00:00.000Z" }), lead("B", { createdAt: "2026-01-02T00:00:00.000Z" }), lead("N", { createdAt: undefined })], T0);
      expect(await ids()).toEqual(["N", "B", "A"]);
      expect(await ids({ order: "created_asc" })).toEqual(["A", "B", "N"]);
    });

    it("research.forLeads slim keeps status and gate but drops data, usage and feedback", async () => {
      const base = { zohoLeadId: "L1", reason: "new" as const, day: "2026-01-01" };
      const a = await s.research.create({ ...base, requestKey: "slim-a", status: "requested" });
      const usage = { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, webSearches: 0, requests: 1 };
      const gate = { outcome: "pass", reasons: [], dm: "likely", dmSource: "title", preScore: 70, priority: "P1", matchedSignals: [], failedGates: [], basis: "research", evaluatedAt: T0, gateVersion: "t" };
      await s.research.complete(a.record.id, { status: "done", usage, gate: gate as never, data: { sources: [], confidence: "low" } as never });
      const full = (await s.research.forLeads(["L1"]))["L1"]![0]!;
      const slim = (await s.research.forLeads(["L1", "L2"], { slim: true }))["L1"]![0]!;
      expect(full.data).toBeDefined();
      expect(slim.data).toBeUndefined();
      expect(slim.usage).toBeUndefined();
      expect(slim).toMatchObject({ id: full.id, status: "done", gate: { outcome: "pass", priority: "P1" }, requestedAt: full.requestedAt });
      expect(await s.research.forLeads([], { slim: true })).toEqual({});
    });

    it("enrichment.forLeads slim drops the raw provider payload but keeps what decides 'enriched'", async () => {
      const r = await s.enrichment.createRequest({ zohoLeadId: "L1", provider: "apollo", requestKey: "slim-e", reason: "new", day: "2026-01-01" });
      await s.enrichment.complete(r.record.id, { status: "done", data: { email: "a@b.com", raw: { big: "payload" } } });
      const full = (await s.enrichment.forLeads(["L1"]))["L1"]![0]!;
      const slim = (await s.enrichment.forLeads(["L1"], { slim: true }))["L1"]![0]!;
      expect(full.data?.raw).toEqual({ big: "payload" });
      expect(slim.data).toEqual({ email: "a@b.com" });
      expect(slim).toMatchObject({ status: "done", provider: "apollo", requestedAt: full.requestedAt, completedAt: full.completedAt });
    });
  });
}
