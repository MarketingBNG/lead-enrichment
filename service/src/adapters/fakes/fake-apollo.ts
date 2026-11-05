import type { ApolloPort, LeadSourceBatch } from "../../ports/index.js";

/** Serves queued pages in order. Cursor null = page 0; nextCursor is "page:<n>" or null after the last page. */
export class FakeApollo implements ApolloPort {
  private readonly pages: LeadSourceBatch["items"][] = [];
  private readonly failures: Error[] = [];
  readonly calls: (string | null)[] = [];

  addPage(items: LeadSourceBatch["items"]): this { this.pages.push(structuredClone(items)); return this; }
  failNext(error: Error, times = 1): void { for (let i = 0; i < times; i++) this.failures.push(error); }

  async pull(cursor: string | null): Promise<LeadSourceBatch> {
    this.calls.push(cursor);
    const err = this.failures.shift();
    if (err) throw err;
    const idx = cursor === null ? 0 : Number(cursor.replace(/^page:/, ""));
    if (!Number.isInteger(idx) || idx < 0) throw new Error(`invalid cursor ${cursor}`);
    const items = this.pages[idx] ?? [];
    const nextCursor = idx + 1 < this.pages.length ? `page:${idx + 1}` : null;
    return { items: structuredClone(items), nextCursor };
  }
}
