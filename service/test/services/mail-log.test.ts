/** Connected-mailbox email in the lead tracker: matching, dedupe, unknowns, timing. Fake mailbox only; nothing is sent or written. */
import { describe, expect, it } from "vitest";
import { makeTestDeps } from "../helpers/deps.js";
import { FakeMailbox } from "../../src/adapters/fakes/index.js";
import { mailboxSync, mailForLead, mailStats, reliableAfterCall } from "../../src/services/mail-log.js";
import { leadTrack } from "../../src/services/lead-tracker.js";
import { defaultInterval } from "../../src/jobs/scheduler.js";
import type { CallLogEntry, MailMessage } from "../../src/ports/index.js";

const NOW = "2026-03-02T12:00:00.000Z";
const msg = (o: Partial<MailMessage> & Pick<MailMessage, "id" | "at">): MailMessage =>
  ({ mailbox: "rep1@example.com", from: "rep1@example.com", to: ["rohit@acme.example"], cc: [], timeSource: "server", subject: "Proposal", ...o });

function setup() {
  const t = makeTestDeps({ now: NOW });
  const mb = new FakeMailbox();
  (t.deps as { mailbox?: FakeMailbox }).mailbox = mb;
  t.crm.addLead({ id: "R", firstName: "Rohit", lastName: "Verma", company: "Acme", email: "Rohit@Acme.example", ownerId: "rep_1" });
  const calls: CallLogEntry[] = [{ id: "c1", at: "2026-03-01T10:00:00.000Z", direction: "outbound", by: "Riya Rep", durationSec: 600 }];
  (t.crm as unknown as { callLog: () => Promise<CallLogEntry[]> }).callLog = async () => calls;
  return { t, mb, calls };
}
const crmWrites = (t: ReturnType<typeof makeTestDeps>) => t.crm.calls.filter((c) => /^(update|create|convert|add|log|send|complete|transition|write|set)/.test(c.method)).length;

describe("mailboxSync", () => {
  it("files an email under the one lead with that exact address and the salesperson whose mailbox it is; no CRM writes", async () => {
    const { t, mb } = setup();
    mb.add(msg({ id: "m1", at: "2026-03-01T10:40:00.000Z", internetMessageId: "<a@x>" }));
    mb.add(msg({ id: "m2", at: "2026-03-01T11:00:00.000Z", mailbox: "rep1@example.com", from: "rohit@acme.example", to: ["rep1@example.com"] }));
    const before = crmWrites(t);
    const r = await mailboxSync(t.deps);
    expect(r).toMatchObject({ read: 2, kept: 2, ambiguous: 0, unmatched: 0 });
    const m = await mailForLead(t.deps, "R");
    expect(m.map((e) => [e.dir, e.rep])).toEqual([["in", "rep_1"], ["out", "rep_1"]]);
    expect(crmWrites(t)).toBe(before);
  });

  it("the same email in two mailboxes (Cc) and a re-read are kept once", async () => {
    const { t, mb } = setup();
    mb.add(msg({ id: "m1", at: "2026-03-01T10:40:00.000Z", internetMessageId: "<a@x>", cc: ["rep2@example.com"] }));
    mb.add(msg({ id: "other-copy", mailbox: "rep2@example.com", at: "2026-03-01T10:40:00.000Z", internetMessageId: "<A@x>", cc: ["rep2@example.com"] }));
    await mailboxSync(t.deps);
    await t.deps.stores.kv.set("mailbox:since", "2026-01-01T00:00:00.000Z");
    const again = await mailboxSync(t.deps);
    expect(await mailForLead(t.deps, "R")).toHaveLength(1);
    expect((again as { kept: number }).kept).toBe(0);
  });

  it("an address shared by two leads, or no lead, is not attributed (counted, not guessed); internal mail is ignored", async () => {
    const { t, mb } = setup();
    t.crm.addLead({ id: "R2", lastName: "Dup", company: "Acme", email: "rohit@acme.example" });
    mb.add(msg({ id: "a", at: "2026-03-01T10:40:00.000Z" }));
    mb.add(msg({ id: "b", at: "2026-03-01T10:41:00.000Z", to: ["stranger@else.example"] }));
    mb.add(msg({ id: "c", at: "2026-03-01T10:42:00.000Z", to: ["rep2@example.com"] }));
    const r = await mailboxSync(t.deps);
    expect(r).toMatchObject({ ambiguous: 1, unmatched: 1, internal: 1, kept: 0 });
    expect(await mailStats(t.deps)).toMatchObject({ ambiguous: 1 });
  });

  it("does nothing, and the job stays off, when no mailbox is connected", async () => {
    const t = makeTestDeps({ now: NOW });
    expect(await mailboxSync(t.deps)).toEqual({ skipped: true });
    expect(defaultInterval(t.deps, "mailboxSync")).toBe(0);
    (t.deps as { mailbox?: FakeMailbox }).mailbox = new FakeMailbox();
    expect(defaultInterval(t.deps, "mailboxSync")).toBeGreaterThan(0);
  });
});

describe("lead tracker with a connected mailbox", () => {
  it("email after call is timed from the mailbox when clearly after the call ended", async () => {
    const { t, mb } = setup();
    mb.add(msg({ id: "m1", at: "2026-03-01T10:45:00.000Z" }));
    await mailboxSync(t.deps);
    const r = (await leadTrack(t.deps, "R"))!;
    expect(r.emailAfterCall).toMatchObject({ minutesAfterCall: 45, timing: "reliable", source: "mailbox" });
    expect(r.flow.find((s) => s.key === "email")!.state).toBe("done");
  });

  it("an email sent during the call, or timed only by its Date header, is unknown, not 'done'", async () => {
    for (const m of [msg({ id: "d", at: "2026-03-01T10:05:00.000Z" }), msg({ id: "h", at: "2026-03-01T11:30:00.000Z", timeSource: "header" })]) {
      const { t, mb } = setup();
      mb.add(m);
      await mailboxSync(t.deps);
      const r = (await leadTrack(t.deps, "R"))!;
      expect(r.emailAfterCall).toBeNull();
      expect(r.flow.find((s) => s.key === "email")!.state).toBe("unknown");
      expect(r.unknowns.some((u) => u.startsWith("Email after call"))).toBe(true);
    }
  });

  it("an email the rep also marked sent in Sales OS is shown once", async () => {
    const { t, mb } = setup();
    mb.add(msg({ id: "m1", at: "2026-03-01T10:45:00.000Z" }));
    await t.crm.logActivity({ type: "email", channel: "email", timestamp: "2026-03-01T10:50:00.000Z", linked: { type: "lead", id: "R" }, outcome: "sent" });
    await mailboxSync(t.deps);
    const r = (await leadTrack(t.deps, "R"))!;
    const emails = r.messages!.filter((m) => m.channel === "email");
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ source: "mailbox", alsoMarkedSent: true });
  });

  it("without a mailbox, marked-sent timing is kept but labelled approximate", async () => {
    const t = makeTestDeps({ now: NOW });
    t.crm.addLead({ id: "R", lastName: "V", company: "Acme", email: "r@a.example" });
    (t.crm as unknown as { callLog: () => Promise<CallLogEntry[]> }).callLog = async () => [{ id: "c", at: "2026-03-01T10:00:00.000Z", direction: "outbound" }];
    await t.crm.logActivity({ type: "email", channel: "email", timestamp: "2026-03-01T10:30:00.000Z", linked: { type: "lead", id: "R" }, outcome: "sent" });
    const r = (await leadTrack(t.deps, "R"))!;
    expect(r.emailAfterCall).toMatchObject({ minutesAfterCall: 30, timing: "approximate" });
    expect(r.mailbox).toBeNull();
  });

  it("reliableAfterCall: server time only, after the call's end (or 10 min after start with no length)", () => {
    const call = { at: "2026-03-01T10:00:00.000Z", durationSec: null };
    expect(reliableAfterCall({ at: "2026-03-01T10:09:00.000Z", timeSource: "server" }, call)).toBe(false);
    expect(reliableAfterCall({ at: "2026-03-01T10:11:00.000Z", timeSource: "server" }, call)).toBe(true);
    expect(reliableAfterCall({ at: "2026-03-01T10:11:00.000Z", timeSource: "header" }, call)).toBe(false);
  });
});

describe("tracker overview with a connected mailbox", () => {
  it("counts mailbox email per lead and per sender, a marked duplicate once, and uncertain timing as unknown", async () => {
    const { setupEnrichment } = await import("../enrichment/helpers.js");
    const { leadMirrorSync } = await import("../../src/services/lead-mirror.js");
    const { trackerOverview } = await import("../../src/services/lead-tracker.js");
    const t = setupEnrichment({ now: NOW, config: { enrichment: { leadMirror: {} } } });
    const mb = new FakeMailbox();
    (t.deps as { mailbox?: FakeMailbox }).mailbox = mb;
    const mk = (id: string, email: string, first: string) => t.crm.addLead({ id, lastName: id, company: id, email, ownerId: "rep_1", status: "Untouched Lead",
      createdAt: "2026-02-25T10:00:00.000Z", modifiedAt: "2026-02-25T10:00:00.000Z", zohoCalls: { count: 1, first, last: first } } as never);
    mk("A", "a@a.example", "2026-03-01T10:00:00.000Z");
    mk("B", "b@b.example", "2026-03-01T10:00:00.000Z");
    await leadMirrorSync(t.deps);
    mb.add(msg({ id: "1", to: ["a@a.example"], at: "2026-03-01T10:30:00.000Z" }));            // A: reliable, 30 min
    mb.add(msg({ id: "2", to: ["b@b.example"], at: "2026-03-01T10:03:00.000Z" }));            // B: during / right after the call: unknown
    mb.add(msg({ id: "3", from: "b@b.example", to: ["rep1@example.com"], at: "2026-03-01T12:00:00.000Z" })); // reply from B
    await mailboxSync(t.deps);
    const o = await trackerOverview(t.deps, 30, () => true);
    const a = o.leads.find((l) => l.id === "A")!, b = o.leads.find((l) => l.id === "B")!;
    expect(a).toMatchObject({ emails: 1, emailsMailbox: 1, minutesCallToEmail: 30, emailTiming: "reliable" });
    expect(b).toMatchObject({ emails: 1, emailsFromLead: 1, minutesCallToEmail: null, emailTiming: "unknown" });
    const rep = o.reps.find((r) => r.key === "rep_1")!;
    expect(rep).toMatchObject({ mailboxEmailsSent: 2, leadsWithEmailAfterCall: 1, leadsEmailTimingUnknown: 1 });
    expect(o.mailbox).toMatchObject({ provider: "fake" });
  });
});
