/** Postgres RoleStore on Prisma. Semantics match store/roles.ts. */
import type { Clock } from "../../ports/index.js";
import type { AppRole, RoleStore, SeenUser, UserRoleRow } from "../roles.js";
import { iso } from "../shared.js";
import type { Db, Row } from "./pool.js";

const toRole = (r: Row): UserRoleRow => ({ email: r.email, role: r.role as AppRole, updatedBy: r.updated_by, updatedAt: iso(r.updated_at as Date) });
const toSeen = (r: Row): SeenUser => ({ email: r.email, name: r.name, lastSeenAt: iso(r.last_seen_at as Date) });

export function createPgRoleStore(db: Db, clock: Clock): RoleStore {
  const now = () => clock.now();
  return {
    async getRole(email) {
      const r = await db.user_roles.findUnique({ where: { email } });
      return r ? toRole(r) : null;
    },
    async setRole(email, role, by) {
      const t = now();
      const r = await db.user_roles.upsert({
        where: { email }, create: { email, role, updated_by: by, updated_at: t }, update: { role, updated_by: by, updated_at: t },
      });
      return toRole(r);
    },
    async listRoles() {
      return (await db.user_roles.findMany({ orderBy: { email: "asc" } })).map(toRole);
    },
    async touchSeen(email, name) {
      const t = now();
      await db.users_seen.upsert({ where: { email }, create: { email, name, last_seen_at: t }, update: { name, last_seen_at: t } });
    },
    async listSeen() {
      return (await db.users_seen.findMany({ orderBy: { email: "asc" } })).map(toSeen);
    },
    async removeUser(email) {
      await db.user_roles.deleteMany({ where: { email } });
      await db.users_seen.deleteMany({ where: { email } });
    },
  };
}
