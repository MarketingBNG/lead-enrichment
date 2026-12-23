import { describe, expect, it } from "vitest";
import { completePeopleConnect, connectedPeople, disconnectPeople, PEOPLE_SCOPE, peopleConnection, startPeopleConnect, type PeopleConnectConfig } from "../../src/services/people-connect.js";
import { attendanceView } from "../../src/services/attendance.js";
import { loadConfig, saveConfig, setAttendance } from "../../src/services/allocation.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

const ADMIN = { id: "u1", name: "Admin" };
const setup = async (grant: Record<string, unknown> = {}, dayAnswer: unknown = { entries: [{ checkIn: "09:00 AM" }] }) => {
  const t = makeTestDeps({ now: "2026-11-24T07:00:00.000Z" });
  const cfg = { ...previousAllocConfig(), enabled: true };
  cfg.reps = cfg.reps.slice(0, 5).map((r, i) => ({ ...r, email: `r${i}@example.com` }));
  await saveConfig(t.deps, cfg);
  const calls: Array<{ url: string; body: string }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? "") });
    const j = (x: unknown) => new Response(JSON.stringify(x));
    if (String(url).includes("/token/revoke")) return j({ status: "success" });
    if (String(url).includes("grant_type=refresh_token")) return j({ access_token: "acc2", expires_in: 3600 });
    if (String(url).endsWith("/oauth/v2/token")) return j({ access_token: "acc", refresh_token: "REFRESH-SECRET", scope: PEOPLE_SCOPE, expires_in: 3600, ...grant });
    return j(dayAnswer);
  }) as unknown as typeof fetch;
  const c: PeopleConnectConfig = { clientId: "cid", clientSecret: "client-secret", redirectUri: "https://console.example/zoho-people/callback", accountsUrl: "https://accounts.zoho.in", baseUrl: "https://people.zoho.in", fetch: f, clock: t.clock };
  t.deps.peopleConnect = c; t.deps.attendance = connectedPeople(() => t.deps.stores.kv, c);
  const start = async (id = ADMIN.id) => new URL((await startPeopleConnect(t.deps, c, id)).url);
  return { t, c, calls, start };
};

describe("Connect Zoho People", () => {
  it("asks for attendance only, stores the connection encrypted, and reads with it at once", async () => {
    const { t, c, calls, start } = await setup();
    const u = await start();
    expect(u.origin + u.pathname).toBe("https://accounts.zoho.in/oauth/v2/auth");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ scope: "ZohoPeople.attendance.READ", response_type: "code", access_type: "offline", prompt: "consent", redirect_uri: c.redirectUri, client_id: "cid" });
    expect(u.toString()).not.toContain("client-secret");
    expect((await attendanceView(t.deps)).connected).toBe(false);
    expect(await completePeopleConnect(t.deps, c, ADMIN, { code: "CODE", state: u.searchParams.get("state")!, accountsServer: "https://accounts.zoho.in" })).toEqual({ readable: 5, people: 5 });
    const raw = (await t.deps.stores.kv.get("attendance:oauth:token"))!;
    expect(raw).not.toContain("REFRESH-SECRET");
    const v = await attendanceView(t.deps);
    expect(v).toMatchObject({ connected: true, canConnect: true, connection: { by: "Admin" }, mode: "off" });
    expect(JSON.stringify(v)).not.toMatch(/REFRESH|secret/i);
    expect(await t.deps.attendance!.day("r0@example.com", "2026-11-24")).toEqual({ in: true });
    expect(calls.filter((x) => x.url.startsWith("https://people.zoho.in")).every((x) => x.url.includes("getAttendanceEntries"))).toBe(true);
  });
  it("a link works once, for 10 minutes, and only for the admin who started it", async () => {
    const { t, c, calls, start } = await setup();
    const state = (await start()).searchParams.get("state")!;
    await expect(completePeopleConnect(t.deps, c, { id: "u2", name: "Other" }, { code: "C", state })).rejects.toMatchObject({ code: "bad_state" });
    await expect(completePeopleConnect(t.deps, c, ADMIN, { code: "C", state: "wrong" })).rejects.toMatchObject({ code: "bad_state" });
    await completePeopleConnect(t.deps, c, ADMIN, { code: "C", state });
    await expect(completePeopleConnect(t.deps, c, ADMIN, { code: "C", state })).rejects.toMatchObject({ code: "bad_state" });
    const late = (await start()).searchParams.get("state")!; t.clock.advance(11 * 60_000);
    const n = calls.length;
    await expect(completePeopleConnect(t.deps, c, ADMIN, { code: "C", state: late })).rejects.toMatchObject({ code: "bad_state" });
    expect(calls.length).toBe(n);
  });
  it("another region, too much permission, no lasting token or an account that sees nobody: nothing kept, the grant is revoked", async () => {
    const other = await setup(); const st = (await other.start()).searchParams.get("state")!;
    await expect(completePeopleConnect(other.t.deps, other.c, ADMIN, { code: "C", state: st, accountsServer: "https://evil.example" })).rejects.toMatchObject({ code: "wrong_region" });
    expect(other.calls).toEqual([]); // the client secret went nowhere
    for (const [grant, answer, code] of [[{ scope: `${PEOPLE_SCOPE} ZohoPeople.forms.ALL` }, undefined, "scope"], [{ refresh_token: undefined }, undefined, "no_refresh_token"], [{}, { response: { errors: { code: 7218 } } }, "unreadable"], [{ access_token: undefined, error: "invalid_code" }, undefined, "failed"]] as const) {
      const s = await setup(grant, answer);
      await expect(completePeopleConnect(s.t.deps, s.c, ADMIN, { code: "C", state: (await s.start()).searchParams.get("state")! })).rejects.toMatchObject({ code });
      expect(await peopleConnection(s.t.deps)).toBeNull();
      if (code !== "failed") expect(s.calls.some((x) => x.url === "https://accounts.zoho.in/oauth/v2/token/revoke")).toBe(true);
    }
  });
  it("disconnect removes it, revokes it and switches attendance off", async () => {
    const { t, c, start } = await setup();
    await completePeopleConnect(t.deps, c, ADMIN, { code: "C", state: (await start()).searchParams.get("state")! });
    await setAttendance(t.deps, "trial", "Admin");
    expect(await disconnectPeople(t.deps, c, "Admin")).toEqual({ revokedAtZoho: true });
    expect((await loadConfig(t.deps)).attendance).toBeUndefined();
    expect((await attendanceView(t.deps)).connected).toBe(false);
    await expect(t.deps.attendance!.day("r0@example.com", "2026-11-24")).rejects.toThrow("not_connected");
    await expect(disconnectPeople(t.deps, c, "Admin")).rejects.toMatchObject({ code: "not_connected" });
  });
});
