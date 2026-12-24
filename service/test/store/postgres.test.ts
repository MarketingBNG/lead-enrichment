import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, createPgStores, migrate, type Db } from "../../src/store/postgres/index.js";
import { sequentialIds } from "../../src/util/ids.js";
import { storeContract } from "./contract.js";
import { leadMirrorContract } from "./lead-mirror-contract.js";
import { apiKeysContract } from "./api-keys-contract.js";
import { crmPushContract } from "./crm-push-contract.js";
import { createPgCrmPushStore } from "../../src/store/postgres/crm-push.js";
import { createPgApiKeyStore } from "../../src/store/postgres/api-keys.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("postgres stores (prisma)", () => {
  let db: Db;
  beforeAll(async () => {
    await migrate(url!);
    db = createDb(url!);
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); });

  const reset = () => db.$executeRawUnsafe(
    "TRUNCATE events, idempotency_keys, dead_letters, audit_log, review_items, send_attempts, conversations, kv, overlay_records, overlay_tasks, overlay_notes, overlay_activities, overlay_conversations, enrichments, enrichment_credits, lead_research, zoho_leads RESTART IDENTITY");

  crmPushContract("postgres", async () => { await db.$executeRawUnsafe("TRUNCATE crm_push"); return createPgCrmPushStore(db); });

  leadMirrorContract("postgres", async (clock) => {
    await reset();
    return createPgStores(db, clock, sequentialIds());
  });

  storeContract("postgres", async (clock) => {
    await reset();
    return createPgStores(db, clock, sequentialIds());
  });

  apiKeysContract("postgres", async (clock) => {
    await db.$executeRawUnsafe("TRUNCATE api_keys, api_request_log RESTART IDENTITY");
    return createPgApiKeyStore(db, clock, sequentialIds());
  });

  it("migrate is idempotent and records the baseline", async () => {
    expect(await migrate(url!)).toEqual([]);
    const r = await db.$queryRawUnsafe<Array<{ migration_name: string }>>("SELECT migration_name FROM _prisma_migrations");
    expect(r.map((x) => x.migration_name)).toContain("0_baseline");
  }, 120_000);

  it("audit_log rejects UPDATE and DELETE", async () => {
    await reset();
    const { fixedClock } = await import("../../src/util/clock.js");
    const s = createPgStores(db, fixedClock("2026-01-01T00:00:00Z"), sequentialIds());
    const e = await s.audit.append({
      record: { type: "lead", id: "L1" }, action: "x", fields: {}, source: "t", workflowVersion: "1",
      actorType: "human", actorId: "u", reason: "r",
    });
    await expect(db.$executeRawUnsafe("UPDATE audit_log SET reason='hacked' WHERE id=$1", e.id)).rejects.toThrow(/append-only/);
    await expect(db.$executeRawUnsafe("DELETE FROM audit_log WHERE id=$1", e.id)).rejects.toThrow(/append-only/);
  });
});
