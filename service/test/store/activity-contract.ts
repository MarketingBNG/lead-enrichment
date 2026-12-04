/** ActivityStore behaviour every store must have (memory always; Postgres when TEST_DATABASE_URL is set). */
import { describe, expect, it } from "vitest";
import type { ActivityEntry, ActivityStore } from "../../src/ports/index.js";

let n = 0;
export const entry = (o: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id: `a${++n}-${Math.random().toString(36).slice(2)}`, at: "2026-12-01T10:00:00.000Z", actorType: "user", actorId: "ravi@example.com", actorName: "Ravi", role: "manager",
  action: "lead.status", label: "Changed lead status", recordType: "lead", recordId: "L1", recordName: "Asha Rao", method: "POST", route: "/api/leads/:id/status",
  status: 200, ok: true, ms: 12, details: { status: "Contacted" }, ...o,
});

export function activityContract(name: string, make: () => Promise<ActivityStore>): void {
  describe(`activity store (${name})`, () => {
    it("lists newest first (by insert order) and round-trips every field", async () => {
      const s = await make();
      const a = entry({ at: "2026-12-01T10:00:00.000Z", label: "first" }), b = entry({ at: "2026-12-01T09:00:00.000Z", label: "second" });
      await s.append([a, b]);
      const r = await s.list({});
      expect(r.items.map((i) => i.label)).toEqual(["second", "first"]);
      expect(r.next).toBeNull();
      expect(r.items[1]).toEqual(a);
    });

    it("pages with a cursor and stops at the end", async () => {
      const s = await make();
      await s.append(Array.from({ length: 5 }, (_, i) => entry({ label: `row ${i}` })));
      const p1 = await s.list({ limit: 2 });
      expect(p1.items.map((i) => i.label)).toEqual(["row 4", "row 3"]);
      expect(p1.next).toBeTruthy();
      const p2 = await s.list({ limit: 2, before: p1.next! });
      expect(p2.items.map((i) => i.label)).toEqual(["row 2", "row 1"]);
      const p3 = await s.list({ limit: 2, before: p2.next! });
      expect(p3.items.map((i) => i.label)).toEqual(["row 0"]);
      expect(p3.next).toBeNull();
      expect((await s.list({ limit: 5 })).next).toBeNull();
    });

    it("stores the same id once", async () => {
      const s = await make();
      const a = entry();
      await s.append([a]); await s.append([a]);
      expect((await s.list({})).items).toHaveLength(1);
    });

    it("filters: actor, type, action prefix, lead, text, failed, dates", async () => {
      const s = await make();
      await s.append([
        entry({ label: "Changed lead status", actorId: "ravi@example.com", actorName: "Ravi", recordId: "L1", recordName: "Asha Rao", at: "2026-12-01T10:00:00.000Z" }),
        entry({ action: "allocation.assign", label: "Assigned new lead to Ravi", actorType: "system", actorId: "allocation", actorName: "Sales OS", recordId: "L2", recordName: "Bimal 100%", at: "2026-12-02T10:00:00.000Z" }),
        entry({ action: "webhook.zoho", label: "Zoho webhook", actorType: "webhook", actorId: "zoho", actorName: null, recordId: null, recordName: null, ok: false, status: 401, at: "2026-12-03T10:00:00.000Z" }),
      ]);
      const labels = async (q: Parameters<ActivityStore["list"]>[0]) => (await s.list(q)).items.map((i) => i.label);
      expect(await labels({ actor: "allocation" })).toEqual(["Assigned new lead to Ravi"]);
      expect(await labels({ type: "webhook" })).toEqual(["Zoho webhook"]);
      expect(await labels({ action: "allocation" })).toEqual(["Assigned new lead to Ravi"]);
      expect(await labels({ action: "lead.st" })).toEqual(["Changed lead status"]);
      expect(await labels({ action: "ation.assign" })).toEqual([]);
      expect(await labels({ lead: "L2" })).toEqual(["Assigned new lead to Ravi"]);
      expect(await labels({ failed: true })).toEqual(["Zoho webhook"]);
      expect(await labels({ q: "ASHA" })).toEqual(["Changed lead status"]);
      expect(await labels({ q: "sales os" })).toEqual(["Assigned new lead to Ravi"]); // actor name
      expect(await labels({ q: "ravi@" })).toEqual(["Changed lead status"]); // actor id
      expect(await labels({ q: "100%" })).toEqual(["Assigned new lead to Ravi"]); // % is text, not a wildcard
      expect(await labels({ q: "%" })).toEqual(["Assigned new lead to Ravi"]);
      expect(await labels({ from: "2026-12-02T00:00:00Z", to: "2026-12-02T23:59:59Z" })).toEqual(["Assigned new lead to Ravi"]);
      expect(await labels({ from: "2026-12-02T10:00:00Z" })).toEqual(["Zoho webhook", "Assigned new lead to Ravi"]);
    });

    it("people: who appears, with counts and the newest name", async () => {
      const s = await make();
      await s.append([
        entry({ actorId: "ravi@example.com", actorName: "Ravi old" }),
        entry({ actorId: "ravi@example.com", actorName: "Ravi" }),
        entry({ actorId: "ravi@example.com", actorName: null }),
        entry({ actorType: "webhook", actorId: "zoho", actorName: null }),
        entry({ actorId: "old@example.com", at: "2026-01-01T00:00:00.000Z" }),
      ]);
      expect(await s.people("2026-11-01T00:00:00Z")).toEqual([
        { actorType: "user", actorId: "ravi@example.com", actorName: "Ravi", count: 3 },
        { actorType: "webhook", actorId: "zoho", actorName: null, count: 1 },
      ]);
    });

    it("lastAt and prune", async () => {
      const s = await make();
      await s.append([
        entry({ actorId: "u1", action: "session.start", at: "2026-12-01T08:00:00.000Z" }),
        entry({ actorId: "u1", action: "lead.status", at: "2026-12-01T09:00:00.000Z" }),
        entry({ actorId: "u1", action: "session.start", at: "2026-12-01T07:00:00.000Z" }),
      ]);
      expect(await s.lastAt("u1")).toBe("2026-12-01T09:00:00.000Z");
      expect(await s.lastAt("u1", "session.start")).toBe("2026-12-01T08:00:00.000Z");
      expect(await s.lastAt("nobody")).toBeNull();
      expect(await s.prune("2026-12-01T08:00:00.000Z")).toBe(1);
      expect((await s.list({})).items).toHaveLength(2);
      expect(await s.prune("2020-01-01T00:00:00.000Z")).toBe(0);
    });
  });
}
