import { describe, expect, it } from "vitest";
import type { ApiKeyStore, NewApiKey } from "../../src/store/api-keys.js";
import { fixedClock, type FixedClock } from "../../src/util/clock.js";

/** The same checks for the memory and Postgres API key stores. */
export function apiKeysContract(name: string, make: (clock: FixedClock) => Promise<ApiKeyStore>): void {
  const key = (over: Partial<NewApiKey> = {}): NewApiKey => ({
    name: "Dialer", prefix: "sos_live_abc1234", hash: `h-${Math.random()}`, role: "salesperson", actsAsEmail: null, actsForAny: true,
    canSpend: false, ratePerMin: 120, createdBy: "ops@example.com", expiresAt: null, ...over,
  });
  const call = { keyPrefix: "sos_live_abc1234", method: "GET", route: "/api/leads", path: "/api/leads", ms: 5, ip: "1.2.3.4", errorCode: null };

  describe(`api key store (${name})`, () => {
    it("keeps both kinds of person on a key, finds it by hash, revokes once and records use", async () => {
      const clock = fixedClock("2026-12-07T10:00:00Z");
      const s = await make(clock);
      const any = await s.create(key({ hash: "h-any" }));
      const one = await s.create(key({ hash: "h-one", name: "Rep app", actsForAny: false, actsAsEmail: "rep1@example.com" }));
      expect(any).toMatchObject({ actsForAny: true, actsAsEmail: null, role: "salesperson", ratePerMin: 120, revokedAt: null, lastUsedAt: null });
      expect(JSON.stringify(any)).not.toContain("h-any");
      expect(await s.byHash("h-one")).toMatchObject({ id: one.id, actsForAny: false, actsAsEmail: "rep1@example.com" });
      expect(await s.byHash("nope")).toBeNull();
      expect((await s.list()).map((k) => k.id)).toEqual([one.id, any.id]);
      clock.advance(60_000);
      await s.touch(any.id);
      expect((await s.get(any.id))!.lastUsedAt).toBe("2026-12-07T10:01:00.000Z");
      const r1 = await s.revoke(any.id);
      clock.advance(60_000);
      const r2 = await s.revoke(any.id);
      expect(r2!.revokedAt).toBe(r1!.revokedAt);
      expect(await s.revoke("missing")).toBeNull();
    });

    it("deletes a key: gone from the list and from lookups, its log rows kept", async () => {
      const clock = fixedClock("2026-12-07T10:00:00Z");
      const s = await make(clock);
      const a = await s.create(key({ hash: "h-a" }));
      const b = await s.create(key({ hash: "h-b", name: "Other" }));
      await s.log({ ...call, keyId: a.id, status: 200, actedAs: "rep1@example.com" });
      expect(await s.remove(a.id)).toMatchObject({ id: a.id, name: "Dialer" });
      expect(await s.get(a.id)).toBeNull();
      expect(await s.byHash("h-a")).toBeNull();
      expect((await s.list()).map((k) => k.id)).toEqual([b.id]);
      expect(await s.remove(a.id)).toBeNull();
      expect((await s.listLog({ keyId: a.id })).map((r) => r.status)).toEqual([200]);
    });

    it("logs who each call was for, filters by key, person, status and time, pages newest first and purges", async () => {
      const clock = fixedClock("2026-12-07T10:00:00Z");
      const s = await make(clock);
      const k = await s.create(key());
      await s.log({ ...call, keyId: k.id, status: 200, actedAs: "rep1@example.com" });
      clock.advance(1000);
      await s.log({ ...call, keyId: k.id, status: 403, errorCode: "forbidden", actedAs: "rep2@example.com" });
      clock.advance(1000);
      await s.log({ ...call, keyId: null, keyPrefix: null, status: 401, actedAs: null });
      clock.advance(1000);
      await s.log({ ...call, keyId: k.id, status: 200, actedAs: "rep1@example.com" });

      const all = await s.listLog({});
      expect(all.map((r) => [r.status, r.actedAs])).toEqual([[200, "rep1@example.com"], [401, null], [403, "rep2@example.com"], [200, "rep1@example.com"]]);
      expect(all[2]).toMatchObject({ errorCode: "forbidden", keyId: k.id, route: "/api/leads", ip: "1.2.3.4" });
      expect((await s.listLog({ actedAs: "rep1@example.com" })).map((r) => r.seq)).toEqual([all[0]!.seq, all[3]!.seq]);
      expect((await s.listLog({ keyId: k.id, status: "error" })).map((r) => r.status)).toEqual([403]);
      expect((await s.listLog({ status: 401 })).map((r) => r.keyId)).toEqual([null]);
      expect((await s.listLog({ status: "ok", before: all[0]!.seq })).map((r) => r.seq)).toEqual([all[3]!.seq]);
      expect((await s.listLog({ from: "2026-12-07T10:00:01.000Z", to: "2026-12-07T10:00:02.000Z" })).map((r) => r.status)).toEqual([401, 403]);
      expect(await s.listLog({ limit: 2 })).toHaveLength(2);
      expect(await s.purgeLog("2026-12-07T10:00:02.000Z")).toBe(2);
      expect(await s.listLog({})).toHaveLength(2);
    });
    it("counts a key's calls by route, status and person since a time, for the dialer health panel", async () => {
      const clock = fixedClock("2026-12-07T10:00:00Z");
      const s = await make(clock);
      const k = await s.create(key());
      const other = await s.create(key({ hash: "h-other" }));
      await s.log({ ...call, keyId: k.id, status: 200, actedAs: "rep1@example.com", route: "/api/allocation/mine" });
      clock.advance(1000);
      await s.log({ ...call, keyId: k.id, status: 200, actedAs: "rep1@example.com", route: "/api/allocation/mine" });
      await s.log({ ...call, keyId: k.id, status: 200, actedAs: "rep2@example.com", route: "/api/allocation/mine" });
      await s.log({ ...call, keyId: k.id, status: 429, actedAs: null, route: "/api/allocation/mine", errorCode: "rate_limited" });
      await s.log({ ...call, keyId: other.id, status: 200, actedAs: "rep1@example.com", route: "/api/allocation/mine" });
      await s.log({ ...call, keyId: null, keyPrefix: null, status: 401, actedAs: null });
      const sort = (g: Array<{ status: number; actedAs: string | null }>) => [...g].sort((a, b) => a.status - b.status || String(a.actedAs).localeCompare(String(b.actedAs)));
      const g = sort(await s.logGroups({ keyIds: [k.id], since: "2026-12-07T09:00:00Z" }));
      expect(g.map((x) => x as never)).toMatchObject([
        { method: "GET", route: "/api/allocation/mine", status: 200, actedAs: "rep1@example.com", calls: 2, lastAt: "2026-12-07T10:00:01.000Z" },
        { status: 200, actedAs: "rep2@example.com", calls: 1 },
        { status: 429, actedAs: null, calls: 1 },
      ]);
      expect(g).toHaveLength(3);
      expect((await s.logGroups({ keyIds: [k.id, other.id], since: "2026-12-07T09:00:00Z" })).reduce((n, x) => n + x.calls, 0)).toBe(5);
      // Only calls at or after `since`; no keys, no rows.
      expect(await s.logGroups({ keyIds: [k.id], since: "2026-12-07T10:00:02.000Z" })).toEqual([]);
      expect(await s.logGroups({ keyIds: [], since: "2026-12-07T09:00:00Z" })).toEqual([]);
    });
  });
}
