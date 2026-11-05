/** Postgres RoleStore (migration 004_user_roles.sql). Semantics match store/roles.ts. */
import type pg from "pg";
import type { Clock } from "../../ports/index.js";
import type { AppRole, RoleStore, SeenUser, UserRoleRow } from "../roles.js";
import { iso } from "../shared.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const toRole = (r: Row): UserRoleRow => ({ email: r.email, role: r.role as AppRole, updatedBy: r.updated_by, updatedAt: iso(r.updated_at as Date) });
const toSeen = (r: Row): SeenUser => ({ email: r.email, name: r.name, lastSeenAt: iso(r.last_seen_at as Date) });

export function createPgRoleStore(pool: pg.Pool, clock: Clock): RoleStore {
  const now = () => clock.now().toISOString();
  return {
    async getRole(email) {
      const r = await pool.query("SELECT * FROM user_roles WHERE email=$1", [email]);
      return r.rows[0] ? toRole(r.rows[0]) : null;
    },
    async setRole(email, role, by) {
      const r = await pool.query(
        `INSERT INTO user_roles (email, role, updated_by, updated_at) VALUES ($1,$2,$3,$4)
         ON CONFLICT (email) DO UPDATE SET role=EXCLUDED.role, updated_by=EXCLUDED.updated_by, updated_at=EXCLUDED.updated_at
         RETURNING *`, [email, role, by, now()]);
      return toRole(r.rows[0]);
    },
    async listRoles() {
      return (await pool.query("SELECT * FROM user_roles ORDER BY email")).rows.map(toRole);
    },
    async touchSeen(email, name) {
      await pool.query(
        `INSERT INTO users_seen (email, name, last_seen_at) VALUES ($1,$2,$3)
         ON CONFLICT (email) DO UPDATE SET name=EXCLUDED.name, last_seen_at=EXCLUDED.last_seen_at`, [email, name, now()]);
    },
    async listSeen() {
      return (await pool.query("SELECT * FROM users_seen ORDER BY email")).rows.map(toSeen);
    },
  };
}
