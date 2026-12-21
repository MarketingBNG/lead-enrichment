/** In-app notifications (8 Dec 2026): stored for the bell, read by the right people, marked read, kept 90 days. */
import { describe, expect, it } from "vitest";
import { EnvConfig } from "../../src/config/schema.js";
import { buildDeps } from "../../src/container.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { FakeNotifier } from "../../src/adapters/fakes/fake-notifier.js";
import { inAppNotifier, recipientKey, recipientsFor } from "../../src/services/notifications.js";
import { createMemoryNotificationStore } from "../../src/store/memory/notifications.js";
import type { NotificationStore } from "../../src/ports/index.js";
import { setupEnrichment } from "../enrichment/helpers.js";
import { makeTestDeps } from "../helpers/deps.js";

function setup() {
  const t = setupEnrichment({ env: { ALLOWED_EMAIL_DOMAINS: "example.com" } });
  const next = new FakeNotifier();
  const notifier = inAppNotifier(() => t.deps, next);
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  const get = async (cookies: Record<string, string>, url = "/api/notifications") => {
    const r = await app.inject({ method: "GET", url, cookies });
    expect(r.statusCode).toBe(200);
    return r.json();
  };
  return { ...t, next, notifier, app, login, get };
}

describe("in-app notifications", () => {
  it("are stored for the bell and still go to the chat webhook / log", async () => {
    const t = setup();
    await t.notifier.notify("rep_1", "Follow-up due: call Asha", "https://leads.example.com/leads/L1");
    expect(t.next.notifications).toEqual([{ userId: "rep_1", message: "Follow-up due: call Asha", link: "https://leads.example.com/leads/L1" }]);
    const list = await t.deps.stores.notifications!.list(["rep_1"], 10);
    expect(list).toMatchObject([{ recipient: "rep_1", message: "Follow-up due: call Asha", link: "https://leads.example.com/leads/L1" }]);
  });

  it("one message to one person is stored once a day (retries, daily repeats)", async () => {
    const t = setup();
    await t.notifier.notify("Asha@Example.com", "Stale lead: Acme");
    await t.notifier.notify("asha@example.com", "Stale lead: Acme");
    expect(await t.deps.stores.notifications!.countSince(["asha@example.com"], null)).toBe(1);
    t.clock.advance(24 * 3600_000);
    await t.notifier.notify("asha@example.com", "Stale lead: Acme");
    expect(await t.deps.stores.notifications!.countSince(["asha@example.com"], null)).toBe(2);
  });

  it("a store that fails never fails the sender, and the webhook still gets it", async () => {
    const t = setup();
    const broken: NotificationStore = { ...createMemoryNotificationStore(), add: async () => { throw new Error("db down"); } };
    const n = inAppNotifier(() => ({ ...t.deps, stores: { ...t.deps.stores, notifications: broken } }), t.next);
    await expect(n.notify("rep_1", "x")).resolves.toBeUndefined();
    expect(t.next.notifications).toHaveLength(1);
  });

  it("each person reads their own and their role's groups; opening the bell marks all read", async () => {
    const t = setup();
    await t.notifier.notify("rep_1", "Lead given to you: Acme");
    await t.notifier.notify("rep_2", "Lead given to you: Beta");
    await t.notifier.notify("managers", "Research budget at 80%");
    await t.notifier.notify("ops", "Event dead-lettered");
    const rep = await t.login("rep_1"), mgr = await t.login("mgr_1"), ops = await t.login("ops_1");

    const r = await t.get(rep);
    expect(r.items.map((i: { message: string }) => i.message)).toEqual(["Lead given to you: Acme"]);
    expect(r.unread).toBe(1);
    expect(r.items[0].unread).toBe(true);
    expect((await t.get(mgr)).items.map((i: { message: string }) => i.message)).toEqual(["Research budget at 80%"]);
    expect((await t.get(ops)).items.map((i: { message: string }) => i.message).sort()).toEqual(["Event dead-lettered", "Research budget at 80%"]);

    expect((await t.app.inject({ method: "POST", url: "/api/notifications/seen", cookies: rep, payload: {} })).json()).toMatchObject({ unread: 0 });
    expect((await t.get(rep, "/api/notifications/unread")).unread).toBe(0);
    expect((await t.get(rep)).items[0].unread).toBe(false);
    t.clock.advance(60_000);
    await t.notifier.notify("rep_1", "Follow-up due: Acme");
    expect((await t.get(rep, "/api/notifications/unread")).unread).toBe(1);
    // Marking read is per person: the manager's stay unread.
    expect((await t.get(mgr, "/api/notifications/unread")).unread).toBe(1);
  });

  it("marks read only up to the newest one the bell showed; never back in time, never past now", async () => {
    const t = setup();
    await t.notifier.notify("rep_1", "first");
    const rep = await t.login("rep_1");
    const shown = (await t.get(rep)).items[0].at;
    t.clock.advance(1000);
    await t.notifier.notify("rep_1", "arrived while the bell was open");
    const r = await t.app.inject({ method: "POST", url: "/api/notifications/seen", cookies: rep, payload: { upTo: shown } });
    expect(r.json()).toMatchObject({ unread: 1, seenAt: shown });
    // An older upTo does not move it back; a future one stops at now.
    expect((await t.app.inject({ method: "POST", url: "/api/notifications/seen", cookies: rep, payload: { upTo: "2020-01-01T00:00:00Z" } })).json().seenAt).toBe(shown);
    expect((await t.app.inject({ method: "POST", url: "/api/notifications/seen", cookies: rep, payload: { upTo: "2999-01-01T00:00:00Z" } })).json()).toMatchObject({ unread: 0, seenAt: t.clock.now().toISOString() });
    expect((await t.app.inject({ method: "POST", url: "/api/notifications/seen", cookies: rep, payload: { upTo: "soon" } })).statusCode).toBe(400);
  });

  it("a failed clean-up is tried again with the next notification", async () => {
    const t = setup();
    const real = t.deps.stores.notifications!;
    let fail = true, pruned = 0;
    const flaky: NotificationStore = { ...real, prune: async (b) => { if (fail) throw new Error("db blip"); pruned++; return real.prune(b); } };
    const n = inAppNotifier(() => ({ ...t.deps, stores: { ...t.deps.stores, notifications: flaky } }), t.next);
    await n.notify("rep_1", "a");
    fail = false;
    await n.notify("rep_1", "b");
    await n.notify("rep_1", "c");
    expect(pruned).toBe(1);
  });

  it("needs a signed-in person and a whole-number limit", async () => {
    const t = setup();
    expect((await t.app.inject({ method: "GET", url: "/api/notifications" })).statusCode).toBe(401);
    const rep = await t.login("rep_1");
    expect((await t.app.inject({ method: "GET", url: "/api/notifications?limit=abc", cookies: rep })).statusCode).toBe(400);
    expect((await t.get(rep, "/api/notifications?limit=1000")).items).toEqual([]);
  });

  it("drops notifications older than 90 days, once a day", async () => {
    const t = setup();
    await t.notifier.notify("rep_1", "old one");
    t.clock.advance(91 * 86_400_000);
    await t.notifier.notify("rep_1", "new one");
    expect((await t.deps.stores.notifications!.list(["rep_1"], 10)).map((n) => n.message)).toEqual(["new one"]);
  });

  it("recipients: emails in lower case; a person is their email, Zoho user id and role groups", () => {
    expect(recipientKey("  Asha@Example.COM ")).toBe("asha@example.com");
    expect(recipientKey("863422000000346001")).toBe("863422000000346001");
    expect(recipientsFor({ id: "a@x.com", email: "A@x.com", zohoUserId: "z1", role: "salesperson" })).toEqual(["a@x.com", "z1"]);
    expect(recipientsFor({ id: "a@x.com", email: "a@x.com", role: "manager" })).toEqual(["a@x.com", "managers", "all-managers"]);
    expect(recipientsFor({ id: "o@x.com", email: "o@x.com", role: "ops_admin" })).toEqual(["o@x.com", "managers", "all-managers", "ops"]);
    expect(recipientsFor({ id: "api:k1", role: "salesperson" })).toEqual([]);
  });

  it("production wiring: the app's notifier stores every notification", async () => {
    const t = makeTestDeps({});
    const d = await buildDeps(EnvConfig.parse({ NODE_ENV: "test" }), t.config, { log: t.log, stores: t.deps.stores });
    await d.notifier.notify("rep_9", "hello");
    expect((await t.deps.stores.notifications!.list(["rep_9"], 5)).map((n) => n.message)).toEqual(["hello"]);
  });
});
