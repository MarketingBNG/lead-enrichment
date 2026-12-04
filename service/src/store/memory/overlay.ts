/** In-memory OverlayStore (local CRM overlay for ZOHO_READ_ONLY). Semantics match store/postgres/overlay.ts. */
import type { Activity, NextAction, RecordRef } from "../../schemas/canonical.js";
import type {
  Clock, OverlayConversation, OverlayNote, OverlayRecord, OverlayRecordType, OverlayStore, OverlayTask,
} from "../../ports/index.js";
import { iso } from "../shared.js";

const clone = <T>(v: T): T => structuredClone(v);
const sameRef = (a: RecordRef, b: RecordRef) => a.type === b.type && a.id === b.id;

export function createMemoryOverlayStore(clock: Clock): OverlayStore {
  const now = () => clock.now().toISOString();
  const records = new Map<string, OverlayRecord>(); // `${type}:${id}`
  const tasks = new Map<string, OverlayTask>();
  const doneMarkers = new Map<string, { linked: RecordRef; at: string }>(); // Zoho task ids completed locally
  const notes: OverlayNote[] = [];
  const activities: Activity[] = [];
  const conversations = new Map<string, OverlayConversation>();
  const k = (t: OverlayRecordType, id: string) => `${t}:${id}`;

  return {
    async getRecord(type, id) { const r = records.get(k(type, id)); return r ? clone(r) : null; },
    async putLocal(type, id, data) {
      const r: OverlayRecord = { type, id, local: true, data: clone(data), patch: {}, updatedAt: now() };
      records.set(k(type, id), r);
      return clone(r);
    },
    async patch(type, id, patch) {
      const existing = records.get(k(type, id));
      const r: OverlayRecord = existing ?? { type, id, local: false, data: {}, patch: {}, updatedAt: now() };
      for (const [key, v] of Object.entries(clone(patch))) if (v !== undefined) r.patch[key] = v;
      r.updatedAt = now();
      records.set(k(type, id), r);
      return clone(r);
    },
    async unpatch(type, id, keys) {
      const r = records.get(k(type, id));
      if (!r) return;
      for (const key of keys) delete r.patch[key];
      r.updatedAt = now();
    },
    async listRecords(type) { return [...records.values()].filter((r) => r.type === type).map(clone); },

    async addTask(t: NextAction) {
      const task: OverlayTask = { ...clone(t), createdAt: now() };
      tasks.set(t.id, task);
      return clone(task);
    },
    async getTask(id) { const t = tasks.get(id); return t ? clone(t) : null; },
    async completeTask(id, linked) {
      const t = tasks.get(id);
      if (t) { if (t.status === "open") { t.status = "done"; t.completedAt = now(); } return; }
      if (!doneMarkers.has(id)) doneMarkers.set(id, { linked: clone(linked), at: now() });
    },
    async tasksFor(linked) { return [...tasks.values()].filter((t) => sameRef(t.linked, linked)).map(clone); },
    async completedTaskIds(ids) {
      return ids.filter((id) => doneMarkers.has(id) || tasks.get(id)?.status === "done");
    },

    async addNote(n) {
      const note: OverlayNote = { ...clone(n), createdAt: now() };
      notes.push(note);
      return clone(note);
    },
    async notesFor(linked) { return notes.filter((n) => sameRef(n.linked, linked)).map(clone); },

    async addActivity(a) {
      const act: Activity = { ...clone(a), timestamp: iso(a.timestamp) };
      activities.push(act);
      return clone(act);
    },
    async activitiesFor(linked, limit) {
      return activities.filter((a) => sameRef(a.linked, linked))
        .sort((x, y) => Date.parse(y.timestamp) - Date.parse(x.timestamp))
        .slice(0, limit).map(clone);
    },

    async upsertConversation(c) {
      const existing = conversations.get(c.providerRef);
      const rec: OverlayConversation = { ...clone(c), meetingTime: iso(c.meetingTime), id: existing?.id ?? c.id, updatedAt: now() };
      conversations.set(c.providerRef, rec);
      return clone(rec);
    },
    async conversationByProviderRef(ref) { const c = conversations.get(ref); return c ? clone(c) : null; },
  };
}
