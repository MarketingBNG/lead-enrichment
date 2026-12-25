import { describe, expect, it } from "vitest";
import type { CrmPushStore } from "../../src/ports/index.js";

/** Same behaviour for every CrmPushStore. */
export function crmPushContract(name: string, make: () => Promise<CrmPushStore>): void {
  const T = (n: number) => new Date(Date.parse("2026-12-24T05:00:00.000Z") + n * 60_000).toISOString();
  describe(`crm push store: ${name}`, () => {
    it("marks, orders, saves every field and keeps a mark made while sending", async () => {
      const s = await make();
      await s.mark([], T(0)); expect(await s.get([])).toEqual([]); expect(await s.due(T(0), 10)).toEqual([]);
      await s.mark(["b", "a", "a"], T(1)); await s.mark(["c"], T(2)); await s.mark(["c"], T(0));
      expect((await s.due(T(3), 10)).map((r) => r.leadId)).toEqual(["c", "a", "b"]); expect((await s.due(T(3), 1)).length).toBe(1); expect(await s.due(T(3), 0)).toEqual([]);
      const row = { leadId: "a", fails: 2, error: "it's bad", hash: "h", pushedAt: T(3), startedAt: T(3), crmModifiedAt: T(3), savedActivityAt: T(-9), savedModifiedAt: T(-8), filling: { title: "x" }, readyAt: T(3), nextTryAt: T(5), filled: { title: "O'Neil \"CEO\"", employeeCount: 3 } };
      await s.save(row); expect((await s.get(["a"]))[0]).toEqual({ ...row, dirtyAt: T(1) });
      expect((await s.due(T(4), 10)).map((r) => r.leadId)).toEqual(["c", "b"]); expect((await s.due(T(5), 10)).map((r) => r.leadId)).toEqual(["c", "b", "a"]);
      expect((await s.filled("", 10)).map((r) => r.leadId)).toEqual(["a"]); expect(await s.filled("a", 10)).toEqual([]); expect(await s.filled("", 0)).toEqual([]);
      await s.mark(["a"], T(6)); await s.save({ leadId: "a", fails: 0, filled: {} }, T(1)); // marked again while it was being sent
      expect((await s.get(["a"]))[0]).toEqual({ leadId: "a", fails: 0, filled: {}, dirtyAt: T(6) });
      await s.save({ leadId: "a", fails: 0, filled: {}, pushedAt: T(6) }, T(6)); expect((await s.get(["a"]))[0]!.dirtyAt).toBeUndefined();
      await s.mark(["a"], T(7)); expect((await s.get(["a"]))[0]).toMatchObject({ dirtyAt: T(7), pushedAt: T(6) });
      await s.save({ leadId: "new", fails: 0, filled: {} }, T(9)); expect((await s.get(["new"]))[0]).toEqual({ leadId: "new", fails: 0, filled: {} });
      expect(await s.stats()).toEqual({ waiting: 3, sent: 1, failing: 0, stuck: 0, oldestWaiting: T(1), errors: [] });
      await s.save({ leadId: "b", fails: 4, error: "x", filled: {} }); expect(await s.stats()).toMatchObject({ failing: 1, stuck: 1, errors: [{ leadId: "b", error: "x" }] });
    });
  });
}
