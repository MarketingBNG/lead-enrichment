import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { loadConfig, saveConfig, setAttendance } from "../../src/services/allocation.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";

async function setup(client = true) {
  const t = setupEnrichment({ env: { ALLOWED_EMAIL_DOMAINS: "example.com" } });
  const cfg = { ...previousAllocConfig(), enabled: true };
  cfg.reps = cfg.reps.map((r, i) => ({ ...r, email: `p${i}@example.com` }));
  await saveConfig(t.deps, cfg);
  if (client) t.deps.peopleConnect = { clientId: "cid", clientSecret: "shh-secret", redirectUri: "https://console.example/zoho-people/callback", accountsUrl: "https://accounts.zoho.in", baseUrl: "https://people.zoho.in", clock: t.clock, fetch: (async () => new Response("{}", { status: 400 })) as unknown as typeof fetch };
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  const hit = async (method: "GET" | "POST" | "DELETE" | "PUT", url: string, who?: string, payload?: unknown) => app.inject({ method, url, ...(who ? { cookies: await login(who) } : {}), ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  return { ...t, hit };
}
const A = "/api/allocation/attendance";

describe("attendance routes", () => {
  it("connecting is for signed-in admins only", async () => {
    const t = await setup();
    for (const [m, u] of [["POST", `${A}/connect`], ["POST", `${A}/oauth/callback`], ["DELETE", `${A}/connection`]] as const) {
      expect((await t.hit(m, u, undefined, {})).statusCode).toBe(401);
      expect((await t.hit(m, u, "rep_1", {})).statusCode).toBe(403);
      expect((await t.hit(m, u, "mgr_1", {})).statusCode).toBe(403);
    }
    const r = await t.hit("POST", `${A}/connect`, "ops_1", {});
    expect(r.statusCode).toBe(200);
    expect(r.json().url).toContain("https://accounts.zoho.in/oauth/v2/auth?scope=ZohoPeople.attendance.READ");
    expect(r.body).not.toContain("shh-secret");
    const bad = await t.hit("POST", `${A}/oauth/callback`, "ops_1", { code: "THE-CODE", state: "nope" });
    expect([bad.statusCode, bad.json().error]).toEqual([400, "bad_state"]); expect(bad.body).not.toContain("THE-CODE");
  });
  it("not set up: 404 to connect, 409 to switch on; salespeople see nothing", async () => {
    const t = await setup(false);
    expect((await t.hit("POST", `${A}/connect`, "ops_1", {})).statusCode).toBe(404);
    expect((await t.hit("POST", A, "ops_1", { mode: "on" })).statusCode).toBe(409);
    expect((await t.hit("POST", A, "ops_1", { mode: "maybe" })).statusCode).toBe(400);
    expect((await t.hit("GET", A, "rep_1")).statusCode).toBe(403);
    expect((await t.hit("GET", A, "mgr_1")).json()).toMatchObject({ connected: false, canConnect: false, mode: "off" });
  });
  it("switching on is refused while nobody can be read; saving the rules keeps the mode and cannot set it", async () => {
    const t = await setup();
    t.deps.attendance = { day: async () => { throw new Error("zoho_people_unreadable {}"); } };
    expect((await t.hit("POST", A, "ops_1", { mode: "on" })).statusCode).toBe(502);
    expect((await loadConfig(t.deps)).attendance).toBeUndefined();
    t.deps.attendance = { day: async () => ({ in: true }) };
    expect((await t.hit("POST", A, "ops_1", { mode: "trial" })).json().mode).toBe("trial");
    const cfg = await loadConfig(t.deps);
    expect((await t.hit("PUT", "/api/allocation/config", "ops_1", { ...cfg, attendance: { mode: "on", from: "2020-01-01", by: "x" }, away: ["a"] })).statusCode).toBe(200);
    const after = await loadConfig(t.deps);
    expect(after.attendance?.mode).toBe("trial"); expect("away" in after).toBe(false);
    void setAttendance;
  });
});
