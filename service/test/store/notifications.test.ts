/** NotificationStore behaviour every store must have (memory always; Postgres when TEST_DATABASE_URL is set). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NotificationStore } from "../../src/ports/index.js";
import { createMemoryNotificationStore } from "../../src/store/memory/notifications.js";
import { createDb, createPgStores, migrate, type Db } from "../../src/store/postgres/index.js";
import { fixedClock } from "../../src/util/clock.js";
import { sequentialIds } from "../../src/util/ids.js";

function contract(name: string, make: () => Promise<NotificationStore>): void {
  describe(`notification store (${name})`, () => {
    it("lists newest first for any of the recipients, stores an id once, counts since a time, prunes", async () => {
      const s = await make();
      await s.add({ id: "n1", recipient: "a@x.com", message: "one", link: null, at: "2026-12-01T10:00:00.000Z" });
      await s.add({ id: "n2", recipient: "managers", message: "two", link: "https://x/y", at: "2026-12-02T10:00:00.000Z" });
      await s.add({ id: "n3", recipient: "b@x.com", message: "three", link: null, at: "2026-12-03T10:00:00.000Z" });
      await s.add({ id: "n1", recipient: "a@x.com", message: "one again", link: null, at: "2026-12-04T10:00:00.000Z" });
      expect(await s.list(["a@x.com", "managers"], 10)).toEqual([
        { id: "n2", recipient: "managers", message: "two", link: "https://x/y", at: "2026-12-02T10:00:00.000Z" },
        { id: "n1", recipient: "a@x.com", message: "one", link: null, at: "2026-12-01T10:00:00.000Z" },
      ]);
      expect(await s.list(["a@x.com", "managers"], 1)).toHaveLength(1);
      expect(await s.list([], 10)).toEqual([]);
      expect(await s.countSince(["a@x.com", "managers"], null)).toBe(2);
      expect(await s.countSince(["a@x.com", "managers"], "2026-12-01T10:00:00.000Z")).toBe(1);
      expect(await s.countSince([], null)).toBe(0);
      expect(await s.prune("2026-12-02T12:00:00.000Z")).toBe(2);
      expect((await s.list(["a@x.com", "b@x.com", "managers"], 10)).map((n) => n.id)).toEqual(["n3"]);
    });
  });
}

contract("memory", async () => createMemoryNotificationStore());

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("notification store (postgres)", () => {
  let db: Db;
  beforeAll(async () => { await migrate(url!); db = createDb(url!); }, 120_000);
  afterAll(async () => { await db?.$disconnect(); });
  contract("postgres", async () => {
    await db.$executeRawUnsafe("TRUNCATE notifications RESTART IDENTITY");
    return createPgStores(db, fixedClock("2026-12-01T00:00:00Z"), sequentialIds()).notifications!;
  });
});
