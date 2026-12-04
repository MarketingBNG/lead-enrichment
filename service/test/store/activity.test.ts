import { afterAll, beforeAll, describe } from "vitest";
import { createMemoryActivityStore } from "../../src/store/memory/activity.js";
import { createDb, createPgStores, migrate, type Db } from "../../src/store/postgres/index.js";
import { fixedClock } from "../../src/util/clock.js";
import { sequentialIds } from "../../src/util/ids.js";
import { activityContract } from "./activity-contract.js";

activityContract("memory", async () => createMemoryActivityStore());

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("activity store (postgres)", () => {
  let db: Db;
  beforeAll(async () => { await migrate(url!); db = createDb(url!); }, 120_000);
  afterAll(async () => { await db?.$disconnect(); });
  activityContract("postgres", async () => {
    await db.$executeRawUnsafe("TRUNCATE activity_log RESTART IDENTITY");
    return createPgStores(db, fixedClock("2026-12-01T00:00:00Z"), sequentialIds()).activity!;
  });
});
