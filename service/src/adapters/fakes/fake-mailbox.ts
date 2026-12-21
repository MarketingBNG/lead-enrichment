/** In-memory read-only mailbox for tests and dev: seed messages, list them by time. No send. */
import type { MailboxPort, MailMessage } from "../../ports/index.js";

export class FakeMailbox implements MailboxPort {
  readonly provider = "fake";
  readonly messages: MailMessage[] = [];
  add(...m: MailMessage[]): void { this.messages.push(...m); }
  async listMessages(sinceIso: string, cursor: string | null, limit: number) {
    const all = this.messages.filter((m) => m.at >= sinceIso).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
    const off = Number(cursor ?? 0) || 0;
    const items = all.slice(off, off + limit).map((m) => structuredClone(m));
    return { items, nextCursor: off + limit < all.length ? String(off + limit) : null };
  }
}
