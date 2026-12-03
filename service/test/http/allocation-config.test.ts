import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";

async function setup() {
  const t = setupEnrichment({});
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "mgr_1" } });
  const cookies = { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  const get = async () => (await app.inject({ method: "GET", url: "/api/allocation/config", cookies })).json();
  const put = (body: unknown) => app.inject({ method: "PUT", url: "/api/allocation/config", cookies, payload: body as object });
  return { ...t, app, get, put };
}

describe("allocation rules: saving", () => {
  it("keeps the plan fields, allows a name twice (double share) and names the row or person at fault", async () => {
    const t = await setup();
    const cfg = await t.get();
    expect(cfg.planVersion).toBeGreaterThanOrEqual(3);
    const ok = await t.put(cfg);
    expect(ok.statusCode).toBe(200);
    const saved = await t.get();
    expect(saved.rows.find((r: { id: string }) => r.id === "c_linkedin").reps).toEqual(["sadhana", "amit", "sadhana", "ravi"]);
    expect(saved.rows.find((r: { id: string }) => r.id === "b_meta")).toMatchObject({ fewestThisMonth: true, overflow: ["prateek", "ravi"] });
    expect(saved.reps.find((r: { key: string }) => r.key === "debesh").dailyCap).toBe(4.5);

    const neg = structuredClone(saved); neg.reps.find((r: { key: string }) => r.key === "debesh").dailyCap = -1;
    const r1 = await t.put(neg);
    expect(r1.statusCode).toBe(400);
    expect(r1.json().message).toMatch(/Debesh: the daily cap/);

    const order = structuredClone(saved); order.rows[0].firstCallMin = 90;
    const r2 = await t.put(order);
    expect(r2.statusCode).toBe(400);
    expect(r2.json().message).toMatch(/"Canada": "move to next rep" must be at least the first-call minutes/);

    const overflow = structuredClone(saved); overflow.rows.find((r: { id: string }) => r.id === "b_meta").overflow = ["nobody"];
    expect((await t.put(overflow)).json().message).toMatch(/overflow person "nobody"/);
  });

  it("a page opened before the rules were upgraded cannot put the old rows back", async () => {
    const t = await setup();
    const cfg = await t.get();
    const { planVersion: _p, ...stale } = cfg;
    const r = await t.put({ ...stale, rows: cfg.rows.slice(0, 2) });
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toMatch(/Reload the page/);
    expect((await t.get()).rows).toHaveLength(cfg.rows.length);
  });
});
