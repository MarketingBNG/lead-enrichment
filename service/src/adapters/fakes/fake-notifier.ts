import type { Notifier } from "../../ports/index.js";

export interface FakeNotification { userId: string; message: string; link?: string }

export class FakeNotifier implements Notifier {
  readonly notifications: FakeNotification[] = [];
  async notify(userId: string, message: string, link?: string): Promise<void> {
    this.notifications.push(link === undefined ? { userId, message } : { userId, message, link });
  }
  forUser(userId: string): FakeNotification[] { return this.notifications.filter((n) => n.userId === userId); }
}
