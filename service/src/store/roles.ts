/** Console role assignments and the users-seen list (Sales OS DB only; never Zoho). Memory implementation + port. */
import type { Clock } from "../ports/index.js";

export type AppRole = "salesperson" | "manager" | "ops_admin";
export interface UserRoleRow { email: string; role: AppRole; updatedBy: string; updatedAt: string }
export interface SeenUser { email: string; name: string; lastSeenAt: string }

export interface RoleStore {
  /** Assigned role for a lowercase email, or null. */
  getRole(email: string): Promise<UserRoleRow | null>;
  setRole(email: string, role: AppRole, by: string): Promise<UserRoleRow>;
  listRoles(): Promise<UserRoleRow[]>;
  /** Upserts the users-seen entry (name and lastSeenAt). */
  touchSeen(email: string, name: string): Promise<void>;
  listSeen(): Promise<SeenUser[]>;
  /** Deletes the role and users-seen rows (user removed from the app). */
  removeUser(email: string): Promise<void>;
}

export function createMemoryRoleStore(clock: Clock): RoleStore {
  const roles = new Map<string, UserRoleRow>();
  const seen = new Map<string, SeenUser>();
  return {
    async getRole(email) { const r = roles.get(email); return r ? { ...r } : null; },
    async setRole(email, role, by) {
      const row = { email, role, updatedBy: by, updatedAt: clock.now().toISOString() };
      roles.set(email, row);
      return { ...row };
    },
    async listRoles() { return [...roles.values()].map((r) => ({ ...r })); },
    async touchSeen(email, name) { seen.set(email, { email, name, lastSeenAt: clock.now().toISOString() }); },
    async listSeen() { return [...seen.values()].map((s) => ({ ...s })); },
    async removeUser(email) { roles.delete(email); seen.delete(email); },
  };
}
