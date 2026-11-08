import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { createPgStores, createPool, migrate } from "../../src/store/postgres/index.js";
import { sequentialIds } from "../../src/util/ids.js";
import { storeContract } from "./contract.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("postgres stores", () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = createPool(url!);
    await migrate(pool);
  });
  afterAll(async () => { await pool?.end(); });

  const reset = () => pool.query(
    "TRUNCATE events, idempotency_keys, dead_letters, audit_log, review_items, send_attempts, conversations, kv, overlay_records, overlay_tasks, overlay_notes, overlay_activities, overlay_conversations, enrichments, enrichment_credits, lead_research RESTART IDENTITY");

  storeContract("postgres", async (clock) => {
    await reset();
    return createPgStores(pool, clock, sequentialIds());
  });

  it("migrate is idempotent", async () => {
    expect(await migrate(pool)).toEqual([]);
    const r = await pool.query("SELECT name FROM schema_migrations");
    expect(r.rows.map((x) => x.name)).toContain("001_init.sql");
  });

  it("audit_log rejects UPDATE and DELETE", async () => {
    await reset();
    const { fixedClock } = await import("../../src/util/clock.js");
    const s = createPgStores(pool, fixedClock("2026-01-01T00:00:00Z"), sequentialIds());
    const e = await s.audit.append({
      record: { type: "lead", id: "L1" }, action: "x", fields: {}, source: "t", workflowVersion: "1",
      actorType: "human", actorId: "u", reason: "r",
    });
    await expect(pool.query("UPDATE audit_log SET reason='hacked' WHERE id=$1", [e.id])).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM audit_log WHERE id=$1", [e.id])).rejects.toThrow(/append-only/);
  });
});
