/** Departments board storage: one kv entry. Changes run one at a time so two quick clicks never lose each other. */
import type { Deps } from "../deps.js";
import { parseDepartments, type DepartmentsDoc } from "../core/departments.js";

export const DEPARTMENTS_KEY = "org:departments";
let chain: Promise<unknown> = Promise.resolve();

export async function loadDepartments(deps: Deps): Promise<DepartmentsDoc> {
  return parseDepartments(await deps.stores.kv.get(DEPARTMENTS_KEY));
}
/** Apply one change to the latest saved board and save it. */
export function changeDepartments(deps: Deps, f: (doc: DepartmentsDoc) => DepartmentsDoc): Promise<DepartmentsDoc> {
  const run = chain.then(async () => {
    const { unreadable: _, ...next } = f(await loadDepartments(deps));
    await deps.stores.kv.set(DEPARTMENTS_KEY, JSON.stringify(next));
    return next;
  });
  chain = run.catch(() => undefined);
  return run;
}
