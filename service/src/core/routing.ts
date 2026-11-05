import type { CrmUser } from "../schemas/canonical.js";
import type { RoutingConfig } from "../config/schema.js";
import { evalRule, type Rule } from "./rules.js";

export interface RoutingState { cursorByPool: Record<string, number> }
export interface RoutingResult { ownerId: string | null; pool: string; nextState: RoutingState }
export type RoutingSubject = { country?: string; industry?: string; [k: string]: unknown };

export const DEFAULT_POOL = "default";

/** Segment round-robin. First matching rule with a non-empty pool wins, else the default pool. */
export function chooseOwner(
  subject: RoutingSubject,
  cfg: RoutingConfig,
  users: CrmUser[],
  state: RoutingState,
  openCounts: Record<string, number>,
): RoutingResult {
  let pool = DEFAULT_POOL;
  let ids = cfg.defaultPoolUserIds;
  for (const r of cfg.rules) {
    if (r.poolUserIds.length > 0 && r.when.every((w) => evalRule(w as Rule, subject))) {
      pool = r.name;
      ids = r.poolUserIds;
      break;
    }
  }
  const byId = new Map(users.map((u) => [u.id, u]));
  const eligible = (id: string): boolean => {
    const u = byId.get(id);
    if (!u || u.active === false) return false;
    if (cfg.respectCapacity !== false && (openCounts[id] ?? 0) >= (u.capacity ?? 50)) return false;
    return true;
  };
  const start = state.cursorByPool[pool] ?? 0;
  for (let i = 0; i < ids.length; i++) {
    const idx = (start + i) % ids.length;
    const id = ids[idx]!;
    if (eligible(id)) {
      return { ownerId: id, pool, nextState: { cursorByPool: { ...state.cursorByPool, [pool]: (idx + 1) % ids.length } } };
    }
  }
  return { ownerId: null, pool, nextState: { cursorByPool: { ...state.cursorByPool } } };
}
