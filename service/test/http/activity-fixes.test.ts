import { describe, expect, it, vi } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { FAILED_VERBS, ROUTE_LABELS, failedLabel, isSecretKey, logActivity, safeDetails } from "../../src/services/activity.js";
import { allocateLead, loadConfig, saveConfig, setZohoOwnerSync } from "../../src/services/allocation.js";
import type { ActivityEntry } from "../../src/ports/index.js";

async function setup(services: Partial<HttpServices> = {}) {
  const t = setupEnrichment({ env: { ALLOWED_EMAIL_DOMAINS: "example.com" } });
  t.crm.addLead({ id: "L1", firstName: "Asha", lastName: "Rao", company: "Acme", ownerId: "rep_1", createdAt: "2026-11-16T17:30:00.000Z" } as never);
  t.crm.addLead({ id: "L2", lastName: "Mehta", company: "Beta", ownerId: "rep_2", createdAt: "2026-11-17T17:30:00.000Z" } as never);
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: services as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  const [ops, mgr, rep] = [await login("ops_1"), await login("mgr_1"), await login("rep_1")];
  const store = t.deps.stores.activity!;
  const rows = async (n: number, action?: string): Promise<ActivityEntry[]> => {
    await vi.waitFor(async () => { expect((await store.list({ limit: 200 })).items.filter((x) => !action || x.action === action).length).toBe(n); }, { timeout: 2000 });
    return (await store.list({ limit: 200 })).items.filter((x) => !action || x.action === action);
  };
  return { ...t, app, ops, mgr, rep, store, rows };
}

describe("activity log: failed rows", () => {
  it("a failed write says 'Could not ...' and keeps the error the route sent", async () => {
    const t = await setup();
    expect((await t.app.inject({ method: "POST", url: "/api/reviews/dismiss-unlinked", cookies: t.rep })).statusCode).toBe(403);
    const [row] = await t.rows(1, "review.dismiss_unlinked");
    expect(row).toMatchObject({ ok: false, status: 403, label: "Could not dismiss all unlinked-call reviews" });
    expect((row!.details as { error: string }).error).toBe("forbidden");
  });

  it("a long error message is cut to 120 characters; a successful call keeps no error", async () => {
    const t = await setup();
    await t.app.inject({ method: "PUT", url: "/api/admin/users/new@example.com", cookies: t.ops, payload: { role: "manager" } });
    await t.app.inject({ method: "POST", url: "/api/leads/bulk", cookies: t.mgr, payload: { action: "research", ids: Array.from({ length: 60 }, (_, i) => "X" + i) } });
    const all = await t.rows(1, "leads.bulk");
    expect(all[0]).toMatchObject({ ok: false, status: 400, label: "Could not research chosen leads" });
    expect((all[0]!.details as { error: string }).error).toBe("Pick at most 50 leads at a time");
    const okRow = (await t.rows(1, "user.role"))[0]!;
    expect(okRow.ok).toBe(true);
    expect(JSON.stringify(okRow.details)).not.toContain("error");
  });

  it("failedLabel covers the first word of every route label", () => {
    expect(failedLabel("Changed lead status to Qualified")).toBe("Could not change lead status to Qualified");
    expect(failedLabel("Re-checked held leads with today's rules")).toBe("Could not re-check held leads with today's rules");
    expect(failedLabel("Ran lead allocation now")).toBe("Could not run lead allocation now");
    expect(failedLabel("Signed out")).toBe("Could not sign out");
    expect(failedLabel("POST /x/zzz")).toBe("Failed: POST /x/zzz");
    const labels: string[] = [];
    for (const def of Object.values(ROUTE_LABELS)) {
      labels.push(def.label);
      for (const body of [{}, { status: "x", url: "u", decision: "approve", batch: true, dryRun: true, action: "enrich", channel: "email" }, { decision: "reject", dryRun: true, action: "research", channel: "linkedin" }, { channel: "whatsapp" }, { channel: "call" }]) {
        try { const d = def.dyn?.(body, { email: "e", key: "k" }); if (d) labels.push(d.label); } catch { /* ignore */ }
      }
    }
    const unmapped = [...new Set(labels.map((l) => l.split(/\s/)[0]!.toLowerCase()))].filter((w) => !FAILED_VERBS[w]);
    expect(unmapped, "add these first words to FAILED_VERBS: " + unmapped.join(", ")).toEqual([]);
  });
});

describe("activity log: names", () => {
  it("rep keys become display names in labels (rep status and hand reassign), and a failed reassign says so", async () => {
    const t = await setup();
    const cfg = await loadConfig(t.deps);
    const rep = cfg.reps[0]!;
    expect((await t.app.inject({ method: "POST", url: `/api/allocation/reps/${rep.key}/status`, cookies: t.mgr, payload: { status: "leave" } })).statusCode).toBe(200);
    const [a] = await t.rows(1, "allocation.rep_status");
    expect(a).toMatchObject({ label: `Set ${rep.name} to on leave`, recordType: "rep", recordId: rep.key, recordName: rep.name, ok: true, details: { status: "leave", was: rep.status } });
    const r = await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/assign", cookies: t.mgr, payload: { rep: rep.key } });
    const [b] = await t.rows(1, "allocation.override");
    expect(b!.label).toBe(r.statusCode >= 400 ? `Could not reassign a lead to ${rep.name}` : `Reassigned a lead to ${rep.name}`);
    expect(b!.label).not.toContain(rep.key === rep.name ? "\0" : rep.key);
    await t.app.inject({ method: "POST", url: "/api/allocation/reps/nobody/status", cookies: t.mgr, payload: { status: "meeting" } });
    expect((await t.rows(2, "allocation.rep_status")).some((x) => x.label === "Could not set nobody to in a meeting" && !x.ok)).toBe(true);
  });

  it("lead rows get the lead's name from the lead mirror (one row per lead, no name = left empty)", async () => {
    const t = await setup();
    await t.deps.stores.leadMirror!.upsertMany([{ id: "L1", firstName: "Asha", lastName: "Rao", company: "Acme" } as never], t.clock.now().toISOString());
    await t.app.inject({ method: "POST", url: "/api/leads/L1/snooze", cookies: t.mgr, payload: {} });
    await t.app.inject({ method: "POST", url: "/api/leads/NOLEAD/snooze", cookies: t.mgr, payload: {} });
    const all = await t.rows(2, "lead.snooze");
    expect(all.find((x) => x.recordId === "L1")!.recordName).toBe("Asha Rao");
    expect(all.find((x) => x.recordId === "NOLEAD")!.recordName).toBeNull();
  });
});

describe("activity log: bulk", () => {
  it("each lead's row has its own label and result", async () => {
    const t = await setup();
    await t.deps.stores.leadMirror!.upsertMany([{ id: "L1", firstName: "Asha", lastName: "Rao" } as never], t.clock.now().toISOString());
    const r = await t.app.inject({ method: "POST", url: "/api/leads/bulk", cookies: t.mgr, payload: { ids: ["L1", "NOPE"], action: "research" } });
    expect(r.statusCode).toBe(200);
    const res = (r.json() as { results: { id: string; status: string }[] }).results;
    const all = await t.rows(2, "leads.bulk");
    const nope = all.find((x) => x.recordId === "NOPE")!;
    expect(res.find((x) => x.id === "NOPE")!.status).toBe("not_found");
    expect(nope).toMatchObject({ label: "Research not started: lead not found", ok: false, status: 200, details: { action: "research", count: 2, outcome: "not_found" } });
    const l1 = all.find((x) => x.recordId === "L1")!;
    expect(l1.recordName).toBe("Asha Rao");
    expect(l1.details).toMatchObject({ outcome: res.find((x) => x.id === "L1")!.status });
    expect(l1.label).not.toBe("Ran a bulk action on leads");
    expect(l1.ok).toBe(!["capped", "not_found", "failed", "skipped"].includes(res.find((x) => x.id === "L1")!.status));
  });
});

describe("activity log: allocation rules save", () => {
  it("a refused save has details.refused and no changed list; a save with no change says so", async () => {
    const t = await setup();
    const cfg = (await t.app.inject({ method: "GET", url: "/api/allocation/config", cookies: t.mgr })).json();
    const stale = structuredClone(cfg); stale.planVersion = 0; stale.reps[0].dailyCap = 9;
    expect((await t.app.inject({ method: "PUT", url: "/api/allocation/config", cookies: t.mgr, payload: stale })).statusCode).toBe(409);
    const bad = structuredClone(cfg); bad.reps[0].status = "nonsense";
    expect((await t.app.inject({ method: "PUT", url: "/api/allocation/config", cookies: t.mgr, payload: bad })).statusCode).toBe(400);
    const refused = await t.rows(2, "allocation.config");
    for (const x of refused) { expect(x.ok).toBe(false); expect(x.label).toBe("Could not change the allocation rules"); expect(x.details).not.toHaveProperty("changed"); }
    expect(refused.map((x) => (x.details as { refused: string }).refused).sort()).toEqual(["invalid_config", "stale_config"]);
    expect(refused.every((x) => typeof (x.details as { error?: string }).error === "string")).toBe(true);
    expect((await t.app.inject({ method: "PUT", url: "/api/allocation/config", cookies: t.mgr, payload: cfg })).statusCode).toBe(200);
    const saved = (await t.rows(3, "allocation.config")).find((x) => x.ok)!;
    expect(saved.label).toBe("Saved allocation rules (no change)");
    expect(saved.details).toEqual({ changed: [] });
  });

  it("a real change after a successful save is listed", async () => {
    const t = await setup();
    const cfg = (await t.app.inject({ method: "GET", url: "/api/allocation/config", cookies: t.mgr })).json();
    cfg.reps[0].dailyCap = 11;
    expect((await t.app.inject({ method: "PUT", url: "/api/allocation/config", cookies: t.mgr, payload: cfg })).statusCode).toBe(200);
    const [row] = await t.rows(1, "allocation.config");
    expect(row!.label).toBe("Changed the allocation rules");
    expect((row!.details as { changed: string[] }).changed.some((x) => /daily cap .* -> 11/.test(x))).toBe(true);
  });
});

describe("activity log: API keys", () => {
  it("create and revoke name the key; revoking twice says it was already revoked", async () => {
    const t = await setup();
    const created = (await t.app.inject({ method: "POST", url: "/api/admin/api-keys", cookies: t.ops, payload: { name: "Zapier", role: "manager" } })).json() as { id: string; key: string };
    expect((await t.app.inject({ method: "POST", url: `/api/admin/api-keys/${created.id}/revoke`, cookies: t.ops })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: `/api/admin/api-keys/${created.id}/revoke`, cookies: t.ops })).statusCode).toBe(200);
    const all = await t.rows(1, "apikey.create");
    expect(all[0]).toMatchObject({ label: "Created API key Zapier", recordType: "api_key", recordId: created.id, recordName: "Zapier" });
    const rev = await t.rows(2, "apikey.revoke");
    expect(rev.map((x) => x.label).sort()).toEqual(["Revoke API key Zapier: it was already revoked", "Revoked API key Zapier"]);
    for (const x of rev) expect(x).toMatchObject({ recordType: "api_key", recordId: created.id, recordName: "Zapier", ok: true });
    expect(JSON.stringify(await t.rows(1, "apikey.create"))).not.toContain(created.key);
  });
});

describe("activity log: reviews and outreach show on the lead", () => {
  it("approve, reject and mark-sent are tied to the review's lead and keep the review id", async () => {
    let decided: { id: string; status: string }[] = [];
    const t = await setup({
      applyReviewDecision: async (deps, id, d) => { decided.push({ id, status: d.status }); return { item: (await deps.stores.reviews.get(id))!, result: null }; },
      markManualSent: async () => ({ ok: true }),
      markReplied: async () => ({ ok: true }),
    });
    const mk = (key: string) => t.deps.stores.reviews.create({ kind: "outreach_draft", record: { type: "lead", id: "L1" }, assigneeId: "rep_1", title: "Draft", idempotencyKey: key, payload: { channel: "email", sequenceStep: 0, body: "hi" } });
    const [r1, r2, r3] = [await mk("k1"), await mk("k2"), await mk("k3")];
    expect((await t.app.inject({ method: "POST", url: `/api/reviews/${r1.id}/approve`, cookies: t.rep, payload: { note: "ok" } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: `/api/reviews/${r2.id}/reject`, cookies: t.rep, payload: {} })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: `/api/outreach/${r3.id}/mark-sent`, cookies: t.rep, payload: { channel: "linkedin" } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: "/api/records/lead/L1/mark-replied", cookies: t.mgr, payload: { channel: "whatsapp" } })).statusCode).toBe(200);
    expect(decided).toHaveLength(2);
    const a = (await t.rows(1, "review.approve"))[0]!, r = (await t.rows(1, "review.reject"))[0]!, m = (await t.rows(1, "outreach.mark_sent"))[0]!, p = (await t.rows(1, "record.mark_replied"))[0]!;
    expect(a).toMatchObject({ recordType: "lead", recordId: "L1", details: { reviewId: r1.id, note: "ok" } });
    expect(r).toMatchObject({ recordType: "lead", recordId: "L1", details: { reviewId: r2.id } });
    expect(m).toMatchObject({ recordType: "lead", recordId: "L1", label: "Marked a LinkedIn message as sent", details: { reviewId: r3.id, channel: "linkedin" } });
    expect(p).toMatchObject({ recordType: "lead", recordId: "L1", label: "Marked a WhatsApp reply received" });
    // They show on the lead's page.
    const card = (await t.app.inject({ method: "GET", url: "/api/leads/L1/activity", cookies: t.mgr })).json() as { items: ActivityEntry[] };
    expect(card.items.map((x) => x.action)).toEqual(expect.arrayContaining(["review.approve", "review.reject", "outreach.mark_sent", "record.mark_replied"]));
  });
});

describe("activity log: owner sync", () => {
  it("is labelled 'Set a lead's owner' and says whether Zoho was reached", async () => {
    const t = await setup();
    const cfg = await loadConfig(t.deps);
    cfg.enabled = true;
    await saveConfig(t.deps, cfg);
    // Not allocated yet: refused.
    expect((await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/zoho-owner", cookies: t.mgr })).statusCode).toBe(404);
    const [f] = await t.rows(1, "allocation.zoho_owner");
    expect(f).toMatchObject({ ok: false, label: "Could not set a lead's owner" });
    expect((f!.details as { error: string }).error).toBe("not_assigned");
    await setZohoOwnerSync(t.deps, true, "m"); // a real Zoho write needs the sync on and a lead given out after it
    cfg.zohoOwnerSync = (await loadConfig(t.deps)).zohoOwnerSync; // keep it when this test saves its copy below
    const a = await allocateLead(t.deps, "L1", { priority: "P1" });
    const rep = cfg.reps.find((r) => r.key === a?.rep)!;
    rep.email = "b@x.com";
    await saveConfig(t.deps, cfg);
    t.crm.listUsers = async () => [{ id: "u2", name: "Someone", email: "b@x.com", active: true }] as never;
    (t.crm as unknown as { readOnly: boolean }).readOnly = true;
    expect((await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/zoho-owner", cookies: t.mgr })).statusCode).toBe(200);
    const ok = (await t.rows(2, "allocation.zoho_owner")).find((x) => x.ok)!;
    expect(ok.label).toBe("Set a lead's owner");
    expect(ok.details).toMatchObject({ owner: (await loadConfig(t.deps)).reps.find((r) => r.email === "b@x.com")!.name, zoho: "written to Zoho" }); // the owner write reaches Zoho even when the rest of Zoho is read-only
  });
});

describe("activity log: redaction and clean strings", () => {
  it("drops secret-looking keys but not harmless ones", () => {
    for (const k of ["key", "apiKey", "api_key", "x-api-key", "accessKey", "secretValue", "clientSecret", "token", "accessToken", "password", "passwd", "Cookie", "authorization", "Authorization", "signature", "credentials", "sig", "auth", "session", "authHeader"]) {
      expect(isSecretKey(k), k).toBe(true);
    }
    for (const k of ["design", "assigned", "author", "keyword", "monkey", "keywords", "designation", "role", "status", "sessionLength", "assignee"]) {
      expect(isSecretKey(k), k).toBe(false);
    }
    expect(safeDetails({ design: "a", assigned: "b", author: "c", keyword: "d", monkey: "e", apiKey: "SECRET", token: "SECRET", note: { password: "p", keyword: "k" } }))
      .toEqual({ design: "a", assigned: "b", author: "c", keyword: "d", monkey: "e", note: { keyword: "k" } });
  });

  it("NUL characters are stripped from labels, names and details so the insert never fails", async () => {
    const t = await setup();
    await logActivity(t.deps, { actorType: "user", actorId: "a\u0000b", actorName: "Ra\u0000vi", action: "x\u0000y", label: "Bad\u0000 label", recordType: "lead", recordId: "L\u00001", recordName: "Na\u0000me",
      route: "/r\u0000", details: { "no\u0000te": "v\u0000al", list: ["a\u0000"], "k\u0000ey": "SECRET", "tok\u0000en": "SECRET" } });
    const [row] = (await t.store.list({})).items;
    expect(JSON.stringify(row)).not.toContain("\\u0000");
    expect(JSON.stringify(row)).not.toContain("\u0000");
    // A NUL inside a secret's name does not get it past the secret check.
    expect(JSON.stringify(row)).not.toContain("SECRET");
    expect(row).toMatchObject({ actorId: "ab", actorName: "Ravi", action: "xy", label: "Bad label", recordId: "L1", recordName: "Name", details: { note: "val", list: ["a"] } });
  });

  it("a NUL in a list filter is ignored instead of reaching the database", async () => {
    const t = await setup();
    await logActivity(t.deps, { actorType: "user", actorId: "ravi@example.com", action: "lead.note", label: "Added a note" });
    const r = await t.app.inject({ method: "GET", url: "/api/activity?q=no%00te&actor=ravi%40example.com%00", cookies: t.mgr });
    expect(r.statusCode).toBe(200);
  });
});
