import type { MeetingIntel, MeetingIntelPort } from "../../ports/index.js";

export class FakeFireflies implements MeetingIntelPort {
  readonly meetings = new Map<string, MeetingIntel>();
  readonly calls: { method: "getMeeting" | "listCompletedSince"; arg: string }[] = [];
  private readonly failures: Error[] = [];

  addMeeting(meeting: MeetingIntel): void { this.meetings.set(meeting.providerRef, structuredClone(meeting)); }
  failNext(error: Error, times = 1): void { for (let i = 0; i < times; i++) this.failures.push(error); }

  async getMeeting(providerRef: string): Promise<MeetingIntel | null> {
    this.calls.push({ method: "getMeeting", arg: providerRef });
    const err = this.failures.shift();
    if (err) throw err;
    const m = this.meetings.get(providerRef);
    return m ? structuredClone(m) : null;
  }

  async listCompletedSince(sinceIso: string): Promise<string[]> {
    this.calls.push({ method: "listCompletedSince", arg: sinceIso });
    const err = this.failures.shift();
    if (err) throw err;
    const since = Date.parse(sinceIso);
    return [...this.meetings.values()]
      .filter((m) => Date.parse(m.meetingTime) >= since)
      .sort((a, b) => a.meetingTime.localeCompare(b.meetingTime))
      .map((m) => m.providerRef);
  }
}
