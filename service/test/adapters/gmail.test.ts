/** Optional Gmail adapter against a mocked Gmail API (injected fetch, throwaway test key). No real account, credential or network. */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGmailMailbox, addresses, historyKey, GMAIL_SCOPE, MAX_GETS_PER_CALL } from "../../src/adapters/gmail/index.js";
import { TransientError, type KvStore } from "../../src/ports/index.js";
import { makeTestDeps } from "../helpers/deps.js";
import { mailboxSync, mailForLead, mailStats, MAIL_PASS_KEY } from "../../src/services/mail-log.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const KEY = { client_email: "reader@test-project.iam.gserviceaccount.com", private_key: privateKey };
const T0 = Date.parse("2026-03-02T12:00:00.000Z");

interface Msg { id: string; at: number; from: string; to?: string; cc?: string; mid?: string }
/** A tiny Gmail: per mailbox, messages newest first, a history log, and switches for failures. */
function fakeGmail(boxes: Record<string, Msg[]>) {
  const history: Record<string, Array<{ hid: number; id: string; kind: "added" | "deleted" }>> = {};
  const state = { historyId: 100, tokens: "cursor" as "cursor" | "offset", order: "newest" as "newest" | "oldest" | "shuffled", denied: new Set<string>(), expired: new Set<string>(), fail: null as null | { status: number; body?: string; path: RegExp; sub?: string }, gone: new Set<string>() };
  const calls: Array<{ method: string; url: string; sub?: string }> = [];
  const add = (box: string, m: Msg) => { boxes[box]!.unshift(m); state.historyId++; (history[box] ??= []).push({ hid: state.historyId, id: m.id, kind: "added" }); };
  /** Deletes a message the way Gmail would: gone from the list, and a messageDeleted history record. */
  const del = (box: string, id: string) => {
    const i = boxes[box]!.findIndex((x) => x.id === id);
    if (i >= 0) boxes[box]!.splice(i, 1);
    state.historyId++; (history[box] ??= []).push({ hid: state.historyId, id, kind: "deleted" });
  };
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.href === "https://oauth2.googleapis.com/token") {
      const assertion = new URLSearchParams(String(init?.body)).get("assertion")!;
      const claims = JSON.parse(Buffer.from(assertion.split(".")[1]!, "base64url").toString());
      calls.push({ method, url: "token", sub: claims.sub });
      if (state.denied.has(claims.sub)) return Response.json({ error: "unauthorized_client" }, { status: 401 });
      expect(claims).toMatchObject({ iss: KEY.client_email, scope: GMAIL_SCOPE, aud: "https://oauth2.googleapis.com/token" });
      return Response.json({ access_token: `tok-${claims.sub}`, expires_in: 3600 });
    }
    const m = /^\/gmail\/v1\/users\/([^/]+)\/(.*)$/.exec(url.pathname)!;
    const sub = decodeURIComponent(m[1]!), path = m[2]!;
    calls.push({ method, url: `${path}?${url.searchParams}`, sub });
    if (state.fail && state.fail.path.test(path) && (!state.fail.sub || state.fail.sub === sub)) return new Response(state.fail.body ?? "{}", { status: state.fail.status });
    const box = boxes[sub] ?? [];
    if (path === "profile") return Response.json({ emailAddress: sub, historyId: String(state.historyId) });
    if (path === "messages") {
      // Page tokens name the last message delivered (stable when mail is added or deleted), like a real cursor.
      const listed = state.order === "newest" ? box : state.order === "oldest" ? [...box].reverse()
        : [...box].sort((a, b) => (Number(a.id.replace(/\D/g, "")) * 7919 % 101) - (Number(b.id.replace(/\D/g, "")) * 7919 % 101) || a.id.localeCompare(b.id));
      const n = Number(url.searchParams.get("maxResults"));
      const tok = url.searchParams.get("pageToken");
      const startKey = tok ? JSON.parse(tok) as { after: string; pos: number } : null;
      let off = 0;
      // cursor: resume after the last message delivered; offset: resume at a position (shifts when mail before it is deleted).
      if (startKey) { const i = state.tokens === "cursor" ? listed.findIndex((x) => x.id === startKey.after) : -1; off = i >= 0 ? i + 1 : startKey.pos; }
      const page = listed.slice(off, off + n);
      const last = page[page.length - 1];
      return Response.json({ messages: page.map((x) => ({ id: x.id, threadId: x.id })), ...(off + n < listed.length && last ? { nextPageToken: JSON.stringify({ after: last.id, pos: off + n }) } : {}) });
    }
    if (path === "history") {
      const start = Number(url.searchParams.get("startHistoryId"));
      if (state.expired.has(sub)) return new Response("{}", { status: 404 });
      const n = Number(url.searchParams.get("maxResults")), off = Number(url.searchParams.get("pageToken") ?? 0);
      const types = url.searchParams.getAll("historyTypes");
      const all = (history[sub] ?? []).filter((h) => h.hid > start && (h.kind === "added" ? types.includes("messageAdded") : types.includes("messageDeleted")));
      const page = all.slice(off, off + n);
      return Response.json({ history: page.map((h) => ({ id: String(h.hid), ...(h.kind === "added" ? { messagesAdded: [{ message: { id: h.id } }] } : { messagesDeleted: [{ message: { id: h.id } }] }) })), historyId: String(state.historyId),
        ...(off + n < all.length ? { nextPageToken: String(off + n) } : {}) });
    }
    const g = /^messages\/(.+)$/.exec(path);
    if (g) {
      expect(url.searchParams.get("format")).toBe("metadata"); // never full / raw: no body
      const x = box.find((y) => y.id === decodeURIComponent(g[1]!));
      if (!x || state.gone.has(x.id)) return new Response("{}", { status: 404 });
      const headers = [{ name: "From", value: x.from }, ...(x.to ? [{ name: "To", value: x.to }] : []), ...(x.cc ? [{ name: "Cc", value: x.cc }] : []), ...(x.mid ? [{ name: "Message-ID", value: x.mid }] : [])];
      return Response.json({ id: x.id, internalDate: String(x.at), payload: { headers } });
    }
    return new Response("{}", { status: 400 });
  }) as typeof fetch;
  return { fetch, calls, state, add, del };
}
const memKv = (): KvStore & { m: Map<string, string> } => { const m = new Map<string, string>(); return { m, get: async (k) => m.get(k) ?? null, set: async (k, v) => { m.set(k, v); } }; };
const mk = (o: { boxes: Record<string, Msg[]>; kv?: KvStore; mailboxes?: string[] }) => {
  const g = fakeGmail(o.boxes);
  const sleeps: number[] = [];
  let clock = T0;
  const kv = o.kv ?? memKv();
  const mb = createGmailMailbox({ key: KEY, mailboxes: o.mailboxes ?? Object.keys(o.boxes), fetch: g.fetch, kv, now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; } });
  return { mb, g, kv, sleeps };
};
const min = (n: number) => T0 - n * 60_000;

describe("Gmail adapter (mocked)", () => {
  it("parses header addresses without display names", () => {
    expect(addresses('"Rohit, V" <Rohit@Acme.example>, b@x.io')).toEqual(["rohit@acme.example", "b@x.io"]);
  });

  it("full sync: profile first, pages the list, keeps 30 days on a first read, reads headers only, read-only GETs", async () => {
    const box = Array.from({ length: 150 }, (_, i) => ({ id: `m${i}`, at: min(i), from: "rep1@example.com", to: "rohit@acme.example" }));
    const { mb, g, kv } = mk({ boxes: { "rep1@example.com": box } });
    const r1 = await mb.listMessages(new Date(min(120)).toISOString(), null, 100);
    expect(r1.items).toHaveLength(100);
    expect(r1.checkpoint).toBeUndefined(); // not finished: nothing to save yet
    const r2 = await mb.listMessages(new Date(min(120)).toISOString(), r1.nextCursor, 100);
    expect(r2.items).toHaveLength(50); // a FIRST read keeps its own 30 days, whatever the sync's start (m100..m149 are all recent)
    expect(r2.nextCursor).toBeNull();
    expect(await kv.get(historyKey("rep1@example.com"))).toBeNull(); // only commit() saves
    await mb.commit!(r2.checkpoint!);
    expect(await kv.get(historyKey("rep1@example.com"))).toBe("100");
    expect(g.calls[1]!.url).toMatch(/^profile/);
    expect(g.calls.every((c) => c.method === "GET" || c.url === "token")).toBe(true);
    expect(g.calls.some((c) => /format=(full|raw)/.test(c.url))).toBe(false);
  });

  it("bounded: one call reads at most MAX_GETS_PER_CALL headers (plus the page in hand) and paces them under the rate limit", async () => {
    const box = Array.from({ length: 400 }, (_, i) => ({ id: `m${i}`, at: min(i), from: "rep1@example.com", to: "x@y.example" }));
    const { mb, g, sleeps } = mk({ boxes: { "rep1@example.com": box } });
    const r = await mb.listMessages(new Date(min(1000)).toISOString(), null, 100);
    const gets = g.calls.filter((c) => /^messages\//.test(c.url)).length;
    expect(gets).toBeLessThanOrEqual(MAX_GETS_PER_CALL);
    expect(r.nextCursor).not.toBeNull();
    expect(Math.min(...sleeps)).toBeGreaterThan(0);
  });

  it("partial sync: history from the saved id, then the new history id is the checkpoint", async () => {
    const kv = memKv();
    const { mb, g } = mk({ boxes: { "rep1@example.com": [] }, kv });
    await kv.set(historyKey("rep1@example.com"), "100");
    g.add("rep1@example.com", { id: "n1", at: min(1), from: "rohit@acme.example", to: "rep1@example.com" });
    g.add("rep1@example.com", { id: "n2", at: min(0), from: "rep1@example.com", to: "rohit@acme.example" });
    const r = await mb.listMessages(new Date(min(60)).toISOString(), null, 100);
    expect(r.items.map((m) => m.id)).toEqual(["n1", "n2"]);
    expect(g.calls.some((c) => c.url.startsWith("messages?"))).toBe(false); // no full list
    await mb.commit!(r.checkpoint!);
    expect(await kv.get(historyKey("rep1@example.com"))).toBe("102");
  });

  it("expired history id (404): falls back to a full sync and replaces the checkpoint after commit", async () => {
    const kv = memKv();
    const { mb, g } = mk({ boxes: { "rep1@example.com": [{ id: "a", at: min(5), from: "rep1@example.com", to: "rohit@acme.example" }] }, kv });
    await kv.set(historyKey("rep1@example.com"), "7");
    g.state.expired.add("rep1@example.com");
    const r = await mb.listMessages(new Date(min(60)).toISOString(), null, 100);
    expect(r.items.map((m) => m.id)).toEqual(["a"]);
    expect(g.calls.map((c) => c.url.split("?")[0])).toEqual(["token", "history", "profile", "messages", "messages/a", "history"]); // last: churn check
    await mb.commit!(r.checkpoint!);
    expect(await kv.get(historyKey("rep1@example.com"))).toBe("100");
  });

  it("a message deleted between list and read is skipped; rate limits are transient; a mailbox not delegated is a plain error without secrets", async () => {
    const { mb, g } = mk({ boxes: { "rep1@example.com": [{ id: "a", at: min(1), from: "rep1@example.com", to: "r@x.example" }, { id: "b", at: min(2), from: "rep1@example.com", to: "r@x.example" }] } });
    g.state.gone.add("a");
    expect((await mb.listMessages(new Date(min(60)).toISOString(), null, 100)).items.map((m) => m.id)).toEqual(["b"]);

    const t = mk({ boxes: { "rep1@example.com": [] } });
    t.g.state.fail = { status: 429, path: /^profile/ };
    await expect(t.mb.listMessages(new Date(min(60)).toISOString(), null, 100)).rejects.toBeInstanceOf(TransientError);
    t.g.state.fail = { status: 403, body: '{"error":{"message":"User rate limit exceeded"}}', path: /^profile/ };
    await expect(t.mb.listMessages(new Date(min(60)).toISOString(), null, 100)).rejects.toBeInstanceOf(TransientError);
    t.g.state.fail = { status: 403, body: '{"error":{"message":"Delegation denied"}}', path: /^profile/ };
    const err = await t.mb.listMessages(new Date(min(60)).toISOString(), null, 100).catch((e: Error) => e);
    expect(err).not.toBeInstanceOf(TransientError);
    expect(String((err as Error).message)).not.toMatch(/PRIVATE KEY|tok-/);
  });
});

describe("mailboxSync with the Gmail adapter (mocked)", () => {
  const setup = (boxes: Record<string, Msg[]>) => {
    const t = makeTestDeps({ now: new Date(T0).toISOString() });
    t.crm.addLead({ id: "R", firstName: "Rohit", lastName: "V", company: "Acme", email: "rohit@acme.example", ownerId: "rep_1" });
    const g = fakeGmail(boxes);
    const mb = createGmailMailbox({ key: KEY, mailboxes: Object.keys(boxes), fetch: g.fetch, kv: t.deps.stores.kv, sleep: async () => {} });
    (t.deps as { mailbox?: typeof mb }).mailbox = mb;
    return { t, g };
  };

  it("same email in two mailboxes is kept once; a shared lead address is ambiguous, not guessed; nothing but metadata is stored", async () => {
    const { t } = setup({
      "rep1@example.com": [{ id: "a", at: min(10), from: "rep1@example.com", to: "rohit@acme.example", cc: "rep2@example.com", mid: "<same@x>" }],
      "rep2@example.com": [{ id: "z", at: min(10), from: "rep1@example.com", to: "rohit@acme.example", cc: "rep2@example.com", mid: "<SAME@x>" },
        { id: "s", at: min(9), from: "rep2@example.com", to: "shared@two.example" }],
    });
    t.crm.addLead({ id: "S1", lastName: "One", company: "Two", email: "shared@two.example" });
    t.crm.addLead({ id: "S2", lastName: "Two", company: "Two", email: "shared@two.example" });
    const r = await mailboxSync(t.deps);
    expect(r).toMatchObject({ kept: 1, duplicates: 0, ambiguous: 1 });
    const kept = await mailForLead(t.deps, "R");
    expect(kept).toHaveLength(1);
    expect(Object.keys(kept[0]!).sort()).toEqual(["at", "dir", "key", "leadId", "mailbox", "rep", "timeSource"]);
    expect(JSON.stringify(kept)).not.toMatch(/same@x|rohit@acme/i);
  });

  it("a cut-off run resumes at the saved page and the history checkpoint is saved only once the pass is filed", async () => {
    const box = Array.from({ length: 2500 }, (_, i) => ({ id: `m${i}`, at: min(i % 60), from: "rep1@example.com", to: "rohit@acme.example", mid: `<m${i}@x>` }));
    const { t } = setup({ "rep1@example.com": box });
    const first = await mailboxSync(t.deps) as { read: number };
    expect(await t.deps.stores.kv.get(MAIL_PASS_KEY)).toBeTruthy(); // cut off by MAX_PAGES: page saved
    expect(await t.deps.stores.kv.get(historyKey("rep1@example.com"))).toBeNull();
    expect((await mailStats(t.deps) as unknown as { resuming?: boolean }).resuming).toBe(true);
    const second = await mailboxSync(t.deps) as { read: number };
    expect(first.read + second.read).toBe(2500); // nothing re-read, nothing skipped
    expect(await t.deps.stores.kv.get(MAIL_PASS_KEY)).toBe("");
    expect(await t.deps.stores.kv.get(historyKey("rep1@example.com"))).toBe("100");
  });

  it("if filing fails, neither the page nor the checkpoint moves: the next run reads the same mail again", async () => {
    const { t } = setup({ "rep1@example.com": [{ id: "a", at: min(1), from: "rep1@example.com", to: "rohit@acme.example" }] });
    const real = t.crm.findByEmails.bind(t.crm);
    t.crm.findByEmails = async () => { throw new Error("CRM down"); };
    await expect(mailboxSync(t.deps)).rejects.toThrow("CRM down");
    expect(await t.deps.stores.kv.get(historyKey("rep1@example.com"))).toBeNull();
    t.crm.findByEmails = real;
    expect(await mailboxSync(t.deps)).toMatchObject({ kept: 1 });
    expect(await t.deps.stores.kv.get(historyKey("rep1@example.com"))).toBe("100");
  });
});

describe("Gmail initial-sync boundary, isolation and expiry (mocked)", () => {
  const setup = (boxes: Record<string, Msg[]>) => {
    const t = makeTestDeps({ now: new Date(T0).toISOString() });
    t.crm.addLead({ id: "R", firstName: "Rohit", lastName: "V", company: "Acme", email: "rohit@acme.example", ownerId: "rep_1" });
    t.crm.addLead({ id: "P", firstName: "Priya", lastName: "S", company: "Beta", email: "priya@beta.example", ownerId: "rep_2" });
    const g = fakeGmail(boxes);
    const mb = createGmailMailbox({ key: KEY, mailboxes: Object.keys(boxes), fetch: g.fetch, kv: t.deps.stores.kv, sleep: async () => {} });
    (t.deps as { mailbox?: typeof mb }).mailbox = mb;
    return { t, g };
  };
  const ids = async (t: ReturnType<typeof makeTestDeps>, lead: string) => (await mailForLead(t.deps, lead)).length;

  it("mail arriving while a capped full scan spans several runs is read by the first history sync, not skipped", async () => {
    const box = Array.from({ length: 2500 }, (_, i) => ({ id: `m${i}`, at: min(i % 60), from: "rep1@example.com", to: "x@else.example", mid: `<m${i}@x>` }));
    const { t, g } = setup({ "rep1@example.com": box });
    await mailboxSync(t.deps); // cut off mid-scan: checkpoint (history id 100) taken before listing, not yet saved
    g.add("rep1@example.com", { id: "late1", at: T0 + 1000, from: "rohit@acme.example", to: "rep1@example.com", mid: "<late1@x>" });
    await mailboxSync(t.deps); // finishes the scan (late1 may or may not be in it) and commits history id 100
    expect(await t.deps.stores.kv.get(historyKey("rep1@example.com"))).toBe("100");
    g.add("rep1@example.com", { id: "late2", at: T0 + 2000, from: "rep1@example.com", to: "rohit@acme.example", mid: "<late2@x>" });
    const third = await mailboxSync(t.deps); // partial: history after 100 = late1 + late2
    expect(g.calls.filter((c) => c.url.startsWith("history")).length).toBeGreaterThan(0);
    expect(await ids(t, "R")).toBe(2); // both, each once
    expect(third).toMatchObject({ read: 2 });
    expect(await t.deps.stores.kv.get(historyKey("rep1@example.com"))).toBe("102");
  });

  it("one mailbox not delegated is skipped and reported; the other is read and checkpointed; nothing of the key leaks", async () => {
    const { t, g } = setup({
      "rep1@example.com": [{ id: "a", at: min(1), from: "rep1@example.com", to: "rohit@acme.example" }],
      "rep2@example.com": [{ id: "b", at: min(1), from: "rep2@example.com", to: "priya@beta.example" }],
    });
    g.state.denied.add("rep1@example.com");
    const r = await mailboxSync(t.deps) as { problems?: string[] };
    expect(r.problems).toEqual([expect.stringContaining("rep1@example.com (401 unauthorized_client)")]);
    expect(JSON.stringify(r)).not.toMatch(/PRIVATE KEY|tok-|assertion/);
    expect(await ids(t, "P")).toBe(1);
    expect(await t.deps.stores.kv.get(historyKey("rep2@example.com"))).toBe("100");
    expect(await t.deps.stores.kv.get(historyKey("rep1@example.com"))).toBeNull();
    // Granted later: rep1 does its full scan then; rep2 goes on with history.
    g.state.denied.delete("rep1@example.com");
    await mailboxSync(t.deps);
    expect(await ids(t, "R")).toBe(1);
  });

  it("an expired history id only sends that mailbox back to a full scan", async () => {
    const { t, g } = setup({
      "rep1@example.com": [{ id: "a", at: min(1), from: "rep1@example.com", to: "rohit@acme.example" }],
      "rep2@example.com": [{ id: "b", at: min(1), from: "rep2@example.com", to: "priya@beta.example" }],
    });
    await mailboxSync(t.deps);
    g.calls.length = 0;
    g.state.expired.add("rep1@example.com");
    g.add("rep1@example.com", { id: "c", at: T0 + 1, from: "rohit@acme.example", to: "rep1@example.com" });
    await mailboxSync(t.deps);
    const by = (sub: string) => g.calls.filter((c) => c.sub === sub && c.url !== "token").map((c) => c.url.split("?")[0]);
    expect(by("rep1@example.com").slice(0, 3)).toEqual(["history", "profile", "messages"]);
    expect(by("rep2@example.com")).toEqual(["history"]);
    expect(await ids(t, "R")).toBe(2);
  });

  it("a rate limit after some mail was read keeps that progress; the run resumes later", async () => {
    const { t, g } = setup({
      "rep1@example.com": [{ id: "a", at: min(1), from: "rep1@example.com", to: "rohit@acme.example" }],
      "rep2@example.com": [{ id: "b", at: min(1), from: "rep2@example.com", to: "priya@beta.example" }],
    });
    // rep1 is read, then Google rate-limits rep2: rep1's mail and checkpoint are kept, rep2 is resumed next run.
    g.state.fail = { status: 429, path: /^profile/, sub: "rep2@example.com" };
    await expect(mailboxSync(t.deps)).rejects.toBeInstanceOf(TransientError);
    expect(await ids(t, "R")).toBe(1);
    expect(await t.deps.stores.kv.get(historyKey("rep1@example.com"))).toBe("100");
    expect(await t.deps.stores.kv.get(historyKey("rep2@example.com"))).toBeNull();
    g.state.fail = null;
    await mailboxSync(t.deps);
    expect(await ids(t, "P")).toBe(1);
    expect(await ids(t, "R")).toBe(1);
  });
});

describe("container: Gmail stays off until explicitly connected", () => {
  it("no mailbox by default, or with MAILBOX_PROVIDER=gmail but no key / mailboxes; only a full config builds one", async () => {
    const { EnvConfig } = await import("../../src/config/schema.js");
    const { buildDeps } = await import("../../src/container.js");
    const { defaultInterval } = await import("../../src/jobs/scheduler.js");
    const t = makeTestDeps();
    const base = { NODE_ENV: "test", STORE: "memory" };
    const build = (env: Record<string, string>) => buildDeps(EnvConfig.parse({ ...base, ...env }), t.config, { log: t.log });
    expect(EnvConfig.parse({}).MAILBOX_PROVIDER).toBe("none");
    const off = await build({});
    expect(off.mailbox).toBeUndefined();
    expect(defaultInterval(off, "mailboxSync")).toBe(0);
    expect((await build({ MAILBOX_PROVIDER: "gmail", GMAIL_MAILBOXES: "rep1@example.com" })).mailbox).toBeUndefined();
    const on = await build({ MAILBOX_PROVIDER: "gmail", GMAIL_MAILBOXES: "rep1@example.com", GMAIL_SERVICE_ACCOUNT_JSON: JSON.stringify(KEY) });
    expect(on.mailbox?.provider).toBe("gmail");
    expect(JSON.stringify(t.log.lines)).not.toMatch(/PRIVATE KEY/);
  });
});

describe("Gmail: list order is not trusted, coverage is surfaced (mocked)", () => {
  const setup = (boxes: Record<string, Msg[]>, order: "newest" | "oldest" | "shuffled") => {
    const t = makeTestDeps({ now: new Date(T0).toISOString() });
    t.crm.addLead({ id: "R", firstName: "Rohit", lastName: "V", company: "Acme", email: "rohit@acme.example", ownerId: "rep_1" });
    const g = fakeGmail(boxes);
    g.state.order = order;
    const mb = createGmailMailbox({ key: KEY, mailboxes: Object.keys(boxes), fetch: g.fetch, kv: t.deps.stores.kv, sleep: async () => {} });
    (t.deps as { mailbox?: typeof mb }).mailbox = mb;
    return { t, g, mb };
  };
  // 2,500 messages: 5 recent ones to the lead spread through the mailbox, the rest outside the 30-day window. More than one run reads.
  const mixed = (): Msg[] => Array.from({ length: 2500 }, (_, i) => i % 500 === 0
    ? { id: `n${i}`, at: min(i), from: "rep1@example.com", to: "rohit@acme.example", mid: `<n${i}@x>` }
    : { id: `o${i}`, at: T0 - 60 * 86_400_000 - i * 60_000, from: "rep1@example.com", to: "x@else.example" });

  for (const order of ["newest", "oldest", "shuffled"] as const) {
    it(`${order}-first list: no early stop; every in-window email is found; coverage is "scanning" until the scan is filed`, async () => {
      const { t, mb } = setup({ "rep1@example.com": mixed() }, order);
      const states: string[] = [];
      for (let run = 0; run < 10; run++) {
        await mailboxSync(t.deps);
        const cov = (await mb.coverage!())[0]!;
        states.push(cov.state);
        if (cov.state === "complete") break;
      }
      expect(states[0]).toBe("scanning"); // one run (about 2,000 reads) is not enough: still scanning
      expect(states[states.length - 1]).toBe("complete");
      expect((await mailForLead(t.deps, "R")).length).toBe(5);
      expect((await mb.coverage!())[0]).toMatchObject({ state: "complete", scanned: 2500 });
    });
  }

  it("while a mailbox is still being read, the tracker shows missing email as unknown and coverage as partial", async () => {
    const { t, mb } = setup({ "rep1@example.com": mixed() }, "oldest");
    (t.crm as unknown as { callLog: () => Promise<Array<{ id: string; at: string; direction: "outbound" }>> }).callLog = async () => [{ id: "c", at: new Date(min(700)).toISOString(), direction: "outbound" }];
    // One adapter call only (not a whole run): the scan is mid-way.
    const r1 = await mb.listMessages(new Date(T0 - 30 * 86_400_000).toISOString(), null, 100);
    expect(r1.nextCursor).not.toBeNull();
    const { leadTrack } = await import("../../src/services/lead-tracker.js");
    const tr = (await leadTrack(t.deps, "R"))!;
    expect(tr.mailbox).toMatchObject({ complete: false });
    expect(tr.flow.find((s) => s.key === "email")).toMatchObject({ state: "unknown", detail: "mail still being read" });
    expect(tr.unknowns.some((u) => u.includes("coverage is partial"))).toBe(true);
  });

  it("a mailbox that fails stays 'failed' (never complete) and the tracker says coverage is partial", async () => {
    const { t, g, mb } = setup({ "rep1@example.com": [{ id: "a", at: min(1), from: "rep1@example.com", to: "rohit@acme.example" }],
      "rep2@example.com": [{ id: "b", at: min(1), from: "rep2@example.com", to: "rohit@acme.example" }] }, "newest");
    g.state.denied.add("rep2@example.com");
    await mailboxSync(t.deps);
    const cov = await mb.coverage!();
    expect(cov.map((c) => c.state)).toEqual(["complete", "failed"]);
    expect(cov[1]!.problem).toContain("401");
    const { leadTrack } = await import("../../src/services/lead-tracker.js");
    expect((await leadTrack(t.deps, "R"))!.mailbox).toMatchObject({ complete: false });
  });

  it("mail deleted between pages (already listed or not yet listed) neither breaks the scan nor skips the others", async () => {
    const box = Array.from({ length: 250 }, (_, i) => ({ id: `m${i}`, at: min(i), from: "rep1@example.com", to: "rohit@acme.example", mid: `<m${i}@x>` }));
    const { mb } = setup({ "rep1@example.com": box }, "newest"); // the fake serves this same array
    const since = new Date(T0 - 30 * 86_400_000).toISOString();
    const r1 = await mb.listMessages(since, null, 100);
    box.splice(box.findIndex((x) => x.id === "m50"), 1);  // already read
    box.splice(box.findIndex((x) => x.id === "m150"), 1); // not read yet: simply gone
    const ids = new Set(r1.items.map((m) => m.id));
    let cur = r1.nextCursor;
    while (cur) { const r = await mb.listMessages(since, cur, 100); r.items.forEach((m) => ids.add(m.id)); cur = r.nextCursor; }
    expect(ids.size).toBe(249); // 250 - m150; m50 was read before it was deleted; nothing else skipped
    expect(ids.has("m150")).toBe(false);
  });

  it("an expired history id marks the mailbox 'scanning' again until the new full read is filed", async () => {
    const { t, g, mb } = setup({ "rep1@example.com": [{ id: "a", at: min(1), from: "rep1@example.com", to: "rohit@acme.example" }] }, "newest");
    await mailboxSync(t.deps);
    expect((await mb.coverage!())[0]!.state).toBe("complete");
    g.state.expired.add("rep1@example.com");
    const since = new Date(T0 - 30 * 86_400_000).toISOString();
    const r = await mb.listMessages(since, null, 100);
    expect((await mb.coverage!())[0]).toMatchObject({ state: "scanning", problem: expect.stringContaining("expired") });
    await mb.commit!(r.checkpoint!);
    expect((await mb.coverage!())[0]!.state).toBe("complete");
  });
});

describe("Gmail coverage boundaries (mocked)", () => {
  const DAY = 86_400_000;
  const setup = (boxes: Record<string, Msg[]>, mailboxes = Object.keys(boxes)) => {
    const t = makeTestDeps({ now: new Date(T0).toISOString() });
    t.crm.addLead({ id: "R", firstName: "Rohit", lastName: "V", company: "Acme", email: "rohit@acme.example", ownerId: "rep_1" });
    const g = fakeGmail(boxes);
    const mb = createGmailMailbox({ key: KEY, mailboxes, fetch: g.fetch, kv: t.deps.stores.kv, sleep: async () => {}, now: () => t.clock.now().getTime() });
    (t.deps as { mailbox?: typeof mb }).mailbox = mb;
    return { t, g, mb };
  };
  const callAt = (t: ReturnType<typeof makeTestDeps>, at: number) =>
    ((t.crm as unknown as { callLog: () => Promise<unknown[]> }).callLog = async () => [{ id: "c", at: new Date(at).toISOString(), direction: "outbound", durationSec: 60 }]);
  const lead = async (t: ReturnType<typeof makeTestDeps>) => (await import("../../src/services/lead-tracker.js")).leadTrack(t.deps, "R");

  it("offset page tokens + a deletion between pages: an older in-window email IS skipped, and the scan is marked unverified, not 'none'", async () => {
    const box = Array.from({ length: 150 }, (_, i) => ({ id: `m${i}`, at: min(i), from: "rep1@example.com", to: i === 100 ? "rohit@acme.example" : "x@else.example" }));
    const { t, g, mb } = setup({ "rep1@example.com": box });
    g.state.tokens = "offset";
    const since = new Date(T0 - 30 * DAY).toISOString();
    const r1 = await mb.listMessages(since, null, 100);          // m0..m99
    g.del("rep1@example.com", "m10");                             // already read: list shifts up by one
    const r2 = await mb.listMessages(since, r1.nextCursor, 100); // offset 100 now starts at m101: m100 (to Rohit) is skipped
    expect([...r1.items, ...r2.items].some((m) => m.id === "m100")).toBe(false); // the irreducible risk, reproduced
    await mb.commit!(r2.checkpoint!);
    expect((await mb.coverage!())[0]).toMatchObject({ state: "complete", verified: false, churn: 1 });
    callAt(t, min(140));
    const tr = (await lead(t))!;
    expect(tr.flow.find((s) => s.key === "email")!.state).toBe("unknown"); // never "not_recorded"
    expect(tr.unknowns.some((u) => u.includes("cannot be proven complete"))).toBe(true);
  });

  it("the same scan with cursor-like tokens and no churn is verified", async () => {
    const box = Array.from({ length: 150 }, (_, i) => ({ id: `m${i}`, at: min(i), from: "rep1@example.com", to: "x@else.example" }));
    const { t, mb } = setup({ "rep1@example.com": box });
    await mailboxSync(t.deps);
    expect((await mb.coverage!())[0]).toMatchObject({ verified: true, churn: 0 });
  });

  it("a churn check that cannot run (history expired by the end of a long scan) leaves the mailbox unverified", async () => {
    const { t, g, mb } = setup({ "rep1@example.com": [{ id: "a", at: min(1), from: "rep1@example.com", to: "rohit@acme.example" }] });
    g.state.expired.add("rep1@example.com"); // history.list -> 404 for the churn check
    await mailboxSync(t.deps);
    expect((await mb.coverage!())[0]).toMatchObject({ state: "complete", verified: false });
  });

  it("views and leads older than the 30-day coverage are unknown; the last covered time is the upper bound", async () => {
    const { t, mb } = setup({ "rep1@example.com": [] });
    await mailboxSync(t.deps);
    const cov = (await mb.coverage!())[0]!;
    expect(cov).toMatchObject({ verified: true, coveredFrom: new Date(T0 - 30 * DAY).toISOString(), coveredTo: new Date(T0).toISOString() });
    const { coveredSince, mailCoverage } = await import("../../src/services/mail-log.js");
    const c = await mailCoverage(t.deps);
    expect(coveredSince(c, new Date(T0 - 60 * DAY).toISOString())).toBe(false); // 60-day view
    expect(coveredSince(c, new Date(T0 - 5 * DAY).toISOString())).toBe(true);
    expect(coveredSince(c, new Date(T0 + 60_000).toISOString())).toBe(false);   // after the last read: not known yet
    callAt(t, T0 - 45 * DAY);
    let tr = (await lead(t))!;
    expect(tr.mailbox).toMatchObject({ coversLead: false });
    expect(tr.flow.find((s) => s.key === "email")).toMatchObject({ state: "unknown", detail: "outside the verified mailbox coverage" });
    callAt(t, T0 - 5 * DAY);
    tr = (await lead(t))!;
    expect(tr.flow.find((s) => s.key === "email")).toMatchObject({ state: "not_recorded", detail: `none as of ${new Date(T0).toISOString().replace("T", " ").slice(0, 16)} UTC` });
  });

  it("tracker overview of 60 days: covered leads may say none, older ones are unknown, the view is flagged", async () => {
    const { setupEnrichment } = await import("../enrichment/helpers.js");
    const { leadMirrorSync } = await import("../../src/services/lead-mirror.js");
    const { trackerOverview } = await import("../../src/services/lead-tracker.js");
    const t = setupEnrichment({ now: new Date(T0).toISOString(), config: { enrichment: { leadMirror: {} } } });
    const g = fakeGmail({ "rep1@example.com": [] });
    (t.deps as { mailbox?: unknown }).mailbox = createGmailMailbox({ key: KEY, mailboxes: ["rep1@example.com"], fetch: g.fetch, kv: t.deps.stores.kv, sleep: async () => {}, now: () => T0 });
    const mk = (id: string, daysAgo: number) => t.crm.addLead({ id, lastName: id, company: id, email: `${id}@x.example`, ownerId: "rep_1", status: "Untouched Lead",
      createdAt: new Date(T0 - (daysAgo + 1) * DAY).toISOString(), modifiedAt: new Date(T0 - DAY).toISOString(),
      zohoCalls: { count: 1, first: new Date(T0 - daysAgo * DAY).toISOString(), last: new Date(T0 - daysAgo * DAY).toISOString() } } as never);
    mk("old", 45); mk("new", 5);
    await leadMirrorSync(t.deps);
    await mailboxSync(t.deps);
    const o = await trackerOverview(t.deps, 60, () => true);
    expect(o.mailbox).toMatchObject({ complete: true, verified: true, coversView: false });
    expect(o.gaps[0]).toMatch(/read only from .* but this view starts/);
    expect(o.leads.find((l) => l.id === "old")!.emailCovered).toBe(false);
    expect(o.leads.find((l) => l.id === "new")!.emailCovered).toBe(true);
    expect(o.reps.find((r) => r.key === "rep_1")!.emailCoveragePartial).toBe(true);
    expect((await trackerOverview(t.deps, 7, () => true)).mailbox).toMatchObject({ coversView: true });
  });

  it("a mailbox added later gets its own 30 days back, not the sync's last start; overall coverage starts at the later one", async () => {
    const boxes = { "rep1@example.com": [] as Msg[], "rep2@example.com": [] as Msg[] };
    const first = setup(boxes, ["rep1@example.com"]);
    await mailboxSync(first.t.deps);
    // 20 days later rep2 is added; rep1 goes on by history.
    first.t.clock.set(new Date(T0 + 20 * DAY));
    first.g.add("rep2@example.com", { id: "old2", at: T0 + 20 * DAY - 25 * DAY, from: "rep2@example.com", to: "rohit@acme.example" });
    const mb2 = createGmailMailbox({ key: KEY, mailboxes: ["rep1@example.com", "rep2@example.com"], fetch: first.g.fetch, kv: first.t.deps.stores.kv, sleep: async () => {}, now: () => first.t.clock.now().getTime() });
    (first.t.deps as { mailbox?: unknown }).mailbox = mb2;
    await mailboxSync(first.t.deps);
    const cov = await mb2.coverage();
    expect(cov[1]).toMatchObject({ state: "complete", coveredFrom: new Date(T0 + 20 * DAY - 30 * DAY).toISOString() });
    expect((await mailForLead(first.t.deps, "R")).length).toBe(1); // 25 days before it was added: inside its own window
    const { mailCoverage } = await import("../../src/services/mail-log.js");
    expect((await mailCoverage(first.t.deps))!.coveredFrom).toBe(new Date(T0 + 20 * DAY - 30 * DAY).toISOString()); // later of the two starts
  });

  it("an expired history id re-reads from just before the old covered end, so the interval stays unbroken", async () => {
    const { t, g, mb } = setup({ "rep1@example.com": [] });
    await mailboxSync(t.deps);
    const before = (await mb.coverage!())[0]!;
    t.clock.set(new Date(T0 + 10 * DAY));
    g.state.expired.add("rep1@example.com");
    g.add("rep1@example.com", { id: "gap", at: T0 + 2 * DAY, from: "rohit@acme.example", to: "rep1@example.com" });
    const r = await mb.listMessages(new Date(T0 + 10 * DAY).toISOString(), null, 100); // even if the sync's start were later
    expect(r.items.map((m) => m.id)).toEqual(["gap"]);
    g.state.expired.delete("rep1@example.com");
    await mb.commit!(r.checkpoint!);
    const after = (await mb.coverage!())[0]!;
    expect(after.coveredFrom).toBe(before.coveredFrom);
    expect(after.coveredTo).toBe(new Date(T0 + 10 * DAY).toISOString());
  });
});
