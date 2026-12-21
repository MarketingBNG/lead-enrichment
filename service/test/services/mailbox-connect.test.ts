/** Per-user Gmail consent against a mocked Google (no real client, account or token). */
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { GMAIL_SCOPE, createGmailMailbox, historyKey, coverageKey } from "../../src/adapters/gmail/index.js";
import { CONNECTED_KEY, connectedMailboxes, expectedMailboxes, oauthTokenSource, openToken, sealToken, STATE_TTL_MS, type ConnectConfig } from "../../src/services/mailbox-connect.js";
import { mailboxSync, mailCoverage } from "../../src/services/mail-log.js";

const NOW = "2026-03-02T12:00:00.000Z";
const KEY = randomBytes(32);

/** A tiny Google: authorization codes, PKCE check, refresh, revoke, Gmail profile. */
function fakeGoogle() {
  const codes = new Map<string, { account: string; challenge: string; scope: string; refresh: boolean }>();
  const refresh = new Map<string, string>(); // refresh token -> account
  const access = new Map<string, string>();  // access token -> account
  const revoked: string[] = [];
  /** Other grants a person has in the SAME Google Cloud project (e.g. the console's Google sign-in client). */
  const signIn = new Set<string>();
  const down = { profile: false };
  let n = 0;
  const issue = (account: string) => { const a = `at-${++n}`; access.set(a, account); return a; };
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.href === "https://oauth2.googleapis.com/token") {
      const b = new URLSearchParams(String(init?.body));
      if (b.get("client_secret") !== "test-secret") return Response.json({ error: "invalid_client" }, { status: 401 });
      if (b.get("grant_type") === "authorization_code") {
        const c = codes.get(b.get("code")!);
        codes.delete(b.get("code")!);
        if (!c) return Response.json({ error: "invalid_grant" }, { status: 400 });
        if (createHash("sha256").update(b.get("code_verifier") ?? "").digest("base64url") !== c.challenge) return Response.json({ error: "invalid_grant" }, { status: 400 });
        const rt = `rt-${++n}-${c.account}`;
        if (c.refresh) refresh.set(rt, c.account);
        return Response.json({ access_token: issue(c.account), expires_in: 3600, scope: c.scope, token_type: "Bearer", ...(c.refresh ? { refresh_token: rt } : {}) });
      }
      if (b.get("grant_type") === "refresh_token") {
        const acc = refresh.get(b.get("refresh_token")!);
        if (!acc) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({ access_token: issue(acc), expires_in: 3600, scope: GMAIL_SCOPE });
      }
    }
    if (url.href === "https://oauth2.googleapis.com/revoke") {
      // Google: a revoke removes ALL scopes the person granted to the project and invalidates their tokens for ALL its clients.
      const t = new URLSearchParams(String(init?.body)).get("token")!;
      revoked.push(t);
      const acc = refresh.get(t) ?? access.get(t);
      if (!acc) return new Response("", { status: 400 });
      for (const [k, a] of [...refresh]) if (a === acc) refresh.delete(k);
      for (const [k, a] of [...access]) if (a === acc) access.delete(k);
      signIn.delete(acc);
      return new Response("", { status: 200 });
    }
    const m = /^\/gmail\/v1\/users\/([^/]+)\/(.*)$/.exec(url.pathname);
    if (m) {
      const acc = access.get(String(new Headers(init?.headers).get("authorization")).replace("Bearer ", ""));
      if (!acc) return new Response("{}", { status: 401 });
      if (m[2] === "profile") return down.profile ? new Response("{}", { status: 503 }) : Response.json({ emailAddress: acc, historyId: "100" });
      if (m[2] === "messages") return Response.json({});
      if (m[2] === "history") return Response.json({ historyId: "100" });
    }
    return new Response("{}", { status: 400 });
  }) as typeof fetch;
  /** What Google would do when the person consents in the browser: a code for the state's challenge. */
  const consent = (authUrl: string, o: { account: string; scope?: string; refresh?: boolean }) => {
    const u = new URL(authUrl);
    const code = `code-${++n}`;
    codes.set(code, { account: o.account, challenge: u.searchParams.get("code_challenge")!, scope: o.scope ?? GMAIL_SCOPE, refresh: o.refresh ?? true });
    return { code, state: u.searchParams.get("state")! };
  };
  return { fetch, consent, revoked, refresh, signIn, down };
}

function setup(enabled = true) {
  const t = setupEnrichment({ now: NOW });
  const g = fakeGoogle();
  const cfg: ConnectConfig = { client: { clientId: "test-client", clientSecret: "test-secret", redirectUri: "https://console.example/mailbox" }, tokenKey: KEY, domains: ["example.com"], fetch: g.fetch };
  if (enabled) {
    (t.deps as { mailboxConnect?: ConnectConfig }).mailboxConnect = cfg;
    (t.deps as { mailbox?: unknown }).mailbox = createGmailMailbox({ accessToken: oauthTokenSource(t.deps, cfg), mailboxes: () => connectedMailboxes(t.deps.stores.kv),
      expected: () => expectedMailboxes(t.deps, cfg.domains), fetch: g.fetch, kv: t.deps.stores.kv, sleep: async () => {} });
  }
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  const call = (method: "GET" | "POST" | "DELETE", url: string, cookies: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload ? { payload } : {}) });
  return { t, g, cfg, app, login, call };
}
const kvDump = (t: ReturnType<typeof setupEnrichment>) => JSON.stringify([...((t.deps.stores.kv as unknown as { m?: Map<string, string> }).m ?? [])]);

describe("per-user Gmail consent", () => {
  it("is off by default: every route answers not_enabled and no mailbox is read", async () => {
    const { login, call, t } = setup(false);
    const rep = await login("rep_1");
    expect((await call("GET", "/api/mailbox/connection", rep)).json()).toEqual({ enabled: false });
    for (const [m, u] of [["POST", "/api/mailbox/connect"], ["POST", "/api/mailbox/oauth/callback"], ["DELETE", "/api/mailbox/connection"]] as const)
      expect((await call(m, u, rep, m === "POST" ? {} : undefined)).statusCode).toBe(404);
    expect(t.deps.mailbox).toBeUndefined();
  });

  it("consent URL: only gmail.metadata, offline, fresh consent, no bundled scopes, the user's own account, state and PKCE S256", async () => {
    const { login, call } = setup();
    const r = await call("POST", "/api/mailbox/connect", await login("rep_1"));
    const u = new URL(r.json().url);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ scope: GMAIL_SCOPE, access_type: "offline", prompt: "consent", include_granted_scopes: "false",
      response_type: "code", login_hint: "rep1@example.com", hd: "example.com", code_challenge_method: "S256", client_id: "test-client" });
    expect(u.searchParams.get("state")!.length).toBeGreaterThanOrEqual(40);
  });

  it("only a salesperson or CRM user in an allowed domain can start, and only for their own address", async () => {
    const { login, call, t } = setup();
    t.crm.addUser({ id: "ext", name: "Ext", email: "someone@other.example", role: "salesperson" });
    expect((await call("POST", "/api/mailbox/connect", await login("ext"))).statusCode).toBe(403);
  });

  it("connects: exact scope, same Google account, refresh token stored encrypted only; nothing secret in responses or the activity log", async () => {
    const { login, call, g, t } = setup();
    const rep = await login("rep_1");
    const start = (await call("POST", "/api/mailbox/connect", rep)).json();
    const { code, state } = g.consent(start.url, { account: "rep1@example.com" });
    const r = await call("POST", "/api/mailbox/oauth/callback", rep, { code, state });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ mailbox: "rep1@example.com" });
    expect(await connectedMailboxes(t.deps.stores.kv)).toEqual(["rep1@example.com"]);
    const rt = [...g.refresh.keys()][0]!;
    expect(kvDump(t)).not.toContain(rt); // only ciphertext
    const status = (await call("GET", "/api/mailbox/connection", rep)).json();
    expect(status).toMatchObject({ enabled: true, connected: true, scope: GMAIL_SCOPE });
    expect(JSON.stringify(status)).not.toMatch(/rt-|at-|code-/);
    const log = await t.deps.stores.activity!.list({ limit: 50 });
    expect(JSON.stringify(log)).not.toContain(code);
    expect(JSON.stringify(log)).not.toContain(state);
    expect(log.items.some((e) => e.action === "mailbox.connect")).toBe(true);
  });

  it("callback refuses another user's state, an expired state and a reused state (single use)", async () => {
    const { login, call, g, t } = setup();
    const rep1 = await login("rep_1"), rep2 = await login("rep_2");
    const a = g.consent((await call("POST", "/api/mailbox/connect", rep1)).json().url, { account: "rep1@example.com" });
    expect((await call("POST", "/api/mailbox/oauth/callback", rep2, a)).json()).toMatchObject({ error: "bad_state" }); // stolen link: not rep2's pending connection
    expect((await call("POST", "/api/mailbox/oauth/callback", rep1, a)).statusCode).toBe(200); // the owner can still finish
    expect((await call("POST", "/api/mailbox/oauth/callback", rep1, a)).json()).toMatchObject({ error: "bad_state" }); // single use
    const b = g.consent((await call("POST", "/api/mailbox/connect", rep1)).json().url, { account: "rep1@example.com" });
    t.clock.set(new Date(Date.parse(NOW) + STATE_TTL_MS + 1000));
    expect((await call("POST", "/api/mailbox/oauth/callback", rep1, b)).json()).toMatchObject({ error: "bad_state" });
    expect((await call("POST", "/api/mailbox/oauth/callback", rep1, { code: "x", state: "forged" })).json()).toMatchObject({ error: "bad_state" });
    expect(await connectedMailboxes(t.deps.stores.kv)).toEqual(["rep1@example.com"]); // only the one completed link
  });

  it("a newer connect replaces the pending one: an older link no longer works, and pending links never pile up", async () => {
    const { login, call, g, t } = setup();
    const rep = await login("rep_1");
    const first = g.consent((await call("POST", "/api/mailbox/connect", rep)).json().url, { account: "rep1@example.com" });
    const second = g.consent((await call("POST", "/api/mailbox/connect", rep)).json().url, { account: "rep1@example.com" });
    expect((await call("POST", "/api/mailbox/oauth/callback", rep, first)).json()).toMatchObject({ error: "bad_state" });
    expect((await call("POST", "/api/mailbox/oauth/callback", rep, second)).statusCode).toBe(200);
    expect(kvDump(t).match(/gmail:oauth:pending:/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it("a different Google account, a broader or missing scope, or no refresh token: refused, revoked at Google, nothing stored", async () => {
    for (const [o, err] of [
      [{ account: "someone.else@example.com" }, "wrong_account"],
      [{ account: "rep1@example.com", scope: `${GMAIL_SCOPE} https://www.googleapis.com/auth/gmail.readonly` }, "scope"],
      [{ account: "rep1@example.com", scope: "openid" }, "scope"],
      [{ account: "rep1@example.com", refresh: false }, "no_refresh_token"],
    ] as const) {
      const { login, call, g, t } = setup();
      const rep = await login("rep_1");
      const c = g.consent((await call("POST", "/api/mailbox/connect", rep)).json().url, o);
      expect((await call("POST", "/api/mailbox/oauth/callback", rep, c)).json()).toMatchObject({ error: err });
      expect(g.revoked.length).toBe(1);
      expect(await connectedMailboxes(t.deps.stores.kv)).toEqual([]);
    }
  });

  it("stored grants are bound to their mailbox and key: a copied ciphertext or another key cannot open them", () => {
    const sealed = sealToken(KEY, "rep1@example.com", "secret-refresh");
    expect(openToken(KEY, "rep1@example.com", sealed)).toBe("secret-refresh");
    expect(() => openToken(KEY, "rep2@example.com", sealed)).toThrow();
    expect(() => openToken(randomBytes(32), "rep1@example.com", sealed)).toThrow();
  });

  it("revoked at Google (invalid_grant): that mailbox is dropped and shown not connected; the other mailbox is still read", async () => {
    const { login, call, g, t } = setup();
    for (const [id, acc] of [["rep_1", "rep1@example.com"], ["rep_2", "rep2@example.com"]] as const) {
      const s = await login(id);
      await call("POST", "/api/mailbox/oauth/callback", s, g.consent((await call("POST", "/api/mailbox/connect", s)).json().url, { account: acc }));
    }
    g.refresh.delete([...g.refresh.entries()].find(([, a]) => a === "rep1@example.com")![0]); // user revoked in their Google account
    const r = await mailboxSync(t.deps) as { problems?: string[] };
    expect(r.problems?.[0]).toMatch(/rep1@example.com grant was revoked or expired/);
    expect(await connectedMailboxes(t.deps.stores.kv)).toEqual(["rep2@example.com"]);
    const cov = await t.deps.mailbox!.coverage!();
    expect(cov.find((c) => c.mailbox === "rep1@example.com")!.state).toBe("not_connected");
    expect(cov.find((c) => c.mailbox === "rep2@example.com")!.state).toBe("complete");
    expect((await mailCoverage(t.deps))!.complete).toBe(false); // tracker: partial, never "none"
  });

  it("disconnect revokes at Google and deletes the grant and checkpoint; only managers can disconnect someone else", async () => {
    const { login, call, g, t } = setup();
    const rep1 = await login("rep_1"), rep2 = await login("rep_2"), mgr = await login("mgr_1");
    await call("POST", "/api/mailbox/oauth/callback", rep1, g.consent((await call("POST", "/api/mailbox/connect", rep1)).json().url, { account: "rep1@example.com" }));
    await mailboxSync(t.deps);
    expect(await t.deps.stores.kv.get(historyKey("rep1@example.com"))).toBeTruthy();
    expect((await call("DELETE", "/api/mailbox/connections/rep1@example.com", rep2)).statusCode).toBe(403);
    const r = await call("DELETE", "/api/mailbox/connections/rep1@example.com", mgr);
    expect(r.json()).toMatchObject({ revokedAtGoogle: true, revokeAttempted: true, revokeScope: expect.stringContaining("all of this person's access grants") });
    expect(g.revoked).toHaveLength(1);
    expect(await connectedMailboxes(t.deps.stores.kv)).toEqual([]);
    expect(await t.deps.stores.kv.get(historyKey("rep1@example.com"))).toBe("");
    expect(JSON.parse((await t.deps.stores.kv.get(coverageKey("rep1@example.com")))!)).toMatchObject({ state: "not_connected" });
    expect((await call("DELETE", "/api/mailbox/connection", rep1)).statusCode).toBe(404); // already gone
    expect(await t.deps.stores.kv.get(CONNECTED_KEY)).toBe("[]");
  });

  it("salespeople who never connected count as not connected (coverage partial)", async () => {
    const { t } = setup();
    const cov = await t.deps.mailbox!.coverage!();
    expect(cov.map((c) => [c.mailbox, c.state])).toEqual([["rep1@example.com", "not_connected"], ["rep2@example.com", "not_connected"]]);
    expect((await mailCoverage(t.deps))!.complete).toBe(false);
  });
});

describe("Google revocation is project-wide for that person (modelled)", () => {
  const connect = async (x: ReturnType<typeof setup>, id: string, acc: string, o: { scope?: string } = {}) => {
    const s = await x.login(id);
    return x.call("POST", "/api/mailbox/oauth/callback", s, x.g.consent((await x.call("POST", "/api/mailbox/connect", s)).json().url, { account: acc, ...o }));
  };

  it("disconnect revokes ALL of that person's grants in the project (a shared-project sign-in grant too), and nobody else's", async () => {
    const x = setup();
    x.g.signIn.add("rep1@example.com"); x.g.signIn.add("rep2@example.com");
    await connect(x, "rep_1", "rep1@example.com"); await connect(x, "rep_2", "rep2@example.com");
    const r = await x.call("DELETE", "/api/mailbox/connection", await x.login("rep_1"));
    expect(r.json().note).toMatch(/Revoked at Google. This removed all of this person's access grants/);
    expect(x.g.signIn.has("rep1@example.com")).toBe(false); // the wider effect, disclosed
    expect(x.g.signIn.has("rep2@example.com")).toBe(true);
    expect(await mailboxSync(x.t.deps)).toMatchObject({}); // rep2 still refreshes fine
    expect((await x.t.deps.mailbox!.coverage!()).find((c) => c.mailbox === "rep2@example.com")!.state).toBe("complete");
  });

  it("reconnect does not revoke the old grant (that would revoke the new one too): the new grant keeps working", async () => {
    const x = setup();
    await connect(x, "rep_1", "rep1@example.com");
    await connect(x, "rep_1", "rep1@example.com");
    expect(x.g.revoked).toHaveLength(0);
    const r = await mailboxSync(x.t.deps) as { problems?: string[] };
    expect(r.problems).toBeUndefined();
    expect(await connectedMailboxes(x.t.deps.stores.kv)).toEqual(["rep1@example.com"]);
  });

  it("a refused reconnect on the person's own account also kills their existing grant at Google: it is shown, not hidden", async () => {
    const x = setup();
    await connect(x, "rep_1", "rep1@example.com");
    const r = await connect(x, "rep_1", "rep1@example.com", { scope: "https://www.googleapis.com/auth/gmail.readonly" });
    expect(r.json()).toMatchObject({ error: "scope", message: expect.stringContaining("earlier connection was also revoked") });
    expect(await connectedMailboxes(x.t.deps.stores.kv)).toEqual([]);
    expect((await x.t.deps.mailbox!.coverage!())[0]).toMatchObject({ mailbox: "rep1@example.com", state: "not_connected" });
  });

  it("a refused callback from a DIFFERENT Google account revokes only that account; the existing connection stays", async () => {
    const x = setup();
    await connect(x, "rep_1", "rep1@example.com");
    const r = await connect(x, "rep_1", "someone.else@example.com");
    expect(r.json()).toMatchObject({ error: "wrong_account" });
    expect(r.json().message).not.toContain("earlier connection");
    expect(await connectedMailboxes(x.t.deps.stores.kv)).toEqual(["rep1@example.com"]);
    expect((await mailboxSync(x.t.deps) as { problems?: string[] }).problems).toBeUndefined();
  });

  it("revoke on disconnect can be switched off: removed from Sales OS only, and the answer says the grant stays in the Google account", async () => {
    const x = setup();
    x.cfg.revokeOnDisconnect = false;
    await connect(x, "rep_1", "rep1@example.com");
    const r = await x.call("DELETE", "/api/mailbox/connection", await x.login("rep_1"));
    expect(r.json()).toMatchObject({ revokedAtGoogle: false, revokeAttempted: false, revokeScope: null, note: expect.stringContaining("stays listed in the Google account") });
    expect(x.g.revoked).toHaveLength(0);
    expect(await connectedMailboxes(x.t.deps.stores.kv)).toEqual([]);
  });

  it("warns when the mailbox client shares a Google Cloud project with the console sign-in client", async () => {
    const { sameGoogleProject } = await import("../../src/services/mailbox-connect.js");
    expect(sameGoogleProject("1234-abc.apps.googleusercontent.com", "1234-xyz.apps.googleusercontent.com")).toBe(true);
    expect(sameGoogleProject("1234-abc.apps.googleusercontent.com", "5678-xyz.apps.googleusercontent.com")).toBe(false);
    expect(sameGoogleProject("1234-abc.apps.googleusercontent.com", undefined)).toBe(false);
  });
});

describe("readiness fixes", () => {
  it("Google not confirming the account is reported as such (not 'wrong account'); nothing is stored", async () => {
    const { login, call, g, t } = setup();
    const rep = await login("rep_1");
    const c = g.consent((await call("POST", "/api/mailbox/connect", rep)).json().url, { account: "rep1@example.com" });
    g.down.profile = true;
    const r = await call("POST", "/api/mailbox/oauth/callback", rep, c);
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ error: "unconfirmed" });
    expect(g.revoked).toHaveLength(1);
    expect(await connectedMailboxes(t.deps.stores.kv)).toEqual([]);
  });

  it("the reading list heals itself when its list entry was lost (concurrent connects)", async () => {
    const { login, call, g, t } = setup();
    for (const [id, acc] of [["rep_1", "rep1@example.com"], ["rep_2", "rep2@example.com"]] as const) {
      const s = await login(id);
      await call("POST", "/api/mailbox/oauth/callback", s, g.consent((await call("POST", "/api/mailbox/connect", s)).json().url, { account: acc }));
    }
    await t.deps.stores.kv.set(CONNECTED_KEY, JSON.stringify(["rep2@example.com"])); // a lost write
    expect(await connectedMailboxes(t.deps.stores.kv, await expectedMailboxes(t.deps, ["example.com"]))).toEqual(["rep1@example.com", "rep2@example.com"]);
    await t.deps.stores.kv.set(CONNECTED_KEY, JSON.stringify(["ghost@example.com"])); // listed without a grant: not read
    expect(await connectedMailboxes(t.deps.stores.kv)).toEqual([]);
  });

  it("a department manager can disconnect only their own department's people", async () => {
    const { login, call, g, t } = setup();
    const rep = await login("rep_1");
    await call("POST", "/api/mailbox/oauth/callback", rep, g.consent((await call("POST", "/api/mailbox/connect", rep)).json().url, { account: "rep1@example.com" }));
    const { changeDepartments } = await import("../../src/services/departments.js");
    const { resetScopeCache } = await import("../../src/services/dept-scope.js");
    await changeDepartments(t.deps, () => ({ version: 1, departments: [{ id: "d1", name: "Other", head: "mgr1@example.com", managers: [], members: ["rep2@example.com"] }] }));
    resetScopeCache();
    expect((await call("DELETE", "/api/mailbox/connections/rep1@example.com", await login("mgr_1"))).statusCode).toBe(403);
    expect((await call("DELETE", "/api/mailbox/connections/rep1@example.com", await login("ops_1"))).statusCode).toBe(200);
  });

  it("the container keeps per-user consent off with a non-https redirect in production, or any missing piece", async () => {
    const { EnvConfig } = await import("../../src/config/schema.js");
    const { buildDeps } = await import("../../src/container.js");
    const t = setupEnrichment();
    const full = { NODE_ENV: "test", STORE: "memory", MAILBOX_PROVIDER: "gmail_oauth", GMAIL_OAUTH_CLIENT_ID: "1-a.apps.googleusercontent.com", GMAIL_OAUTH_CLIENT_SECRET: "s",
      GMAIL_OAUTH_REDIRECT_URI: "https://console.example/mailbox", MAILBOX_TOKEN_KEY: randomBytes(32).toString("base64"), MAILBOX_ALLOWED_DOMAINS: "example.com" };
    const build = (e: Record<string, string>) => buildDeps(EnvConfig.parse(e), t.config, { log: t.log });
    expect((await build({ NODE_ENV: "test", STORE: "memory" })).mailboxConnect).toBeUndefined();
    expect((await build(full)).mailboxConnect).toBeDefined();
    expect((await build({ ...full, GMAIL_OAUTH_REDIRECT_URI: "http://console.example/mailbox" })).mailboxConnect).toBeUndefined();
    expect((await build({ ...full, MAILBOX_ALLOWED_DOMAINS: "" })).mailboxConnect).toBeUndefined();
    expect((await build({ ...full, MAILBOX_TOKEN_KEY: "" })).mailboxConnect).toBeUndefined();
    expect(JSON.stringify(t.log.lines)).not.toContain(full.MAILBOX_TOKEN_KEY);
  });
});

describe("concurrent connects: no connected mailbox can drop out of sync", () => {
  it("three simultaneous connects (incl. a non-salesperson manager) that lose list writes are all still read", async () => {
    const x = setup();
    const kv = x.t.deps.stores.kv;
    // Make the shared list a real read-modify-write race: every read of it waits, so concurrent writers all start from the same list.
    const get = kv.get.bind(kv);
    (kv as { get: typeof kv.get }).get = async (k) => { const v = await get(k); if (k === CONNECTED_KEY) await new Promise((r) => setTimeout(r, 30)); return v; };
    const people = [["rep_1", "rep1@example.com"], ["rep_2", "rep2@example.com"], ["mgr_1", "mgr1@example.com"]] as const;
    const sessions = await Promise.all(people.map(([id]) => x.login(id)));
    const consents = await Promise.all(people.map(async ([, acc], i) =>
      x.g.consent((await x.call("POST", "/api/mailbox/connect", sessions[i]!)).json().url, { account: acc })));
    const results = await Promise.all(people.map((_, i) => x.call("POST", "/api/mailbox/oauth/callback", sessions[i]!, consents[i]!)));
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    const listed = JSON.parse((await get(CONNECTED_KEY))!) as string[];
    expect(listed.length).toBeLessThan(3); // the race really lost entries
    const { eligibleMailboxes } = await import("../../src/services/mailbox-connect.js");
    const eligible = await eligibleMailboxes(x.t.deps, ["example.com"]);
    expect(eligible).toContain("mgr1@example.com"); // allowed to connect => enumerated
    expect(await connectedMailboxes(kv, eligible)).toEqual(["mgr1@example.com", "rep1@example.com", "rep2@example.com"]);
    // The real reading path (as wired in the container) reads all three.
    x.t.deps.mailbox = createGmailMailbox({ accessToken: oauthTokenSource(x.t.deps, x.cfg), mailboxes: async () => connectedMailboxes(kv, await eligibleMailboxes(x.t.deps, ["example.com"])),
      expected: () => expectedMailboxes(x.t.deps, ["example.com"]), fetch: x.g.fetch, kv, sleep: async () => {} });
    await mailboxSync(x.t.deps);
    const cov = await x.t.deps.mailbox.coverage!();
    expect(cov.map((c) => [c.mailbox, c.state])).toEqual([["mgr1@example.com", "complete"], ["rep1@example.com", "complete"], ["rep2@example.com", "complete"]]);
  });

  it("allowed and enumerated sets match: every address allowed to connect is found again from its grant", async () => {
    const x = setup();
    const { eligibleMailboxes } = await import("../../src/services/mailbox-connect.js");
    const eligible = await eligibleMailboxes(x.t.deps, ["example.com"]);
    for (const [id, acc] of [["mgr_1", "mgr1@example.com"], ["ops_1", "ops1@example.com"]] as const) {
      const s = await x.login(id);
      const start = await x.call("POST", "/api/mailbox/connect", s);
      expect(start.statusCode).toBe(200); // allowed
      expect(eligible).toContain(acc);     // => enumerated
    }
    // A manager who never connected is not "expected", so coverage does not wait for them.
    expect(await expectedMailboxes(x.t.deps, ["example.com"])).not.toContain("mgr1@example.com");
  });
});
