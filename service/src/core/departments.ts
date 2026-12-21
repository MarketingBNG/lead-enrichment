/**
 * Departments (pure rules, no I/O): a board of people grouped into departments, each with one head, managers and members.
 * People are keyed by sign-in email (lower case). A person is in at most one department. Admins are not stored here:
 * they come from the ops_admin role. A manager placed here sees only their department (services/dept-scope.ts).
 */
export type DeptPlace = "head" | "manager" | "member";
export interface Department { id: string; name: string; head: string | null; managers: string[]; members: string[] }
/** `unreadable`: something was saved but it is not a board (scope then fails closed rather than opening every department). */
export interface DepartmentsDoc { version: number; departments: Department[]; unreadable?: true }

export const emptyDepartments = (): DepartmentsDoc => ({ version: 0, departments: [] });
const norm = (e: string) => e.trim().toLowerCase();
const NAME_MAX = 60;

export class DeptError extends Error {
  constructor(public code: "name_required" | "name_too_long" | "name_taken" | "not_found" | "bad_place", message: string) { super(message); }
}

/** Read whatever was stored into a clean doc (bad entries dropped, emails lower case, one place per person). */
export function parseDepartments(raw: string | null | undefined): DepartmentsDoc {
  if (!raw) return emptyDepartments();
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return { ...emptyDepartments(), unreadable: true }; }
  if (!v || typeof v !== "object" || !Array.isArray((v as Partial<DepartmentsDoc>).departments)) return { ...emptyDepartments(), unreadable: true };
  const o = v as Partial<DepartmentsDoc>;
  const seen = new Set<string>();
  const take = (e: unknown) => { if (typeof e !== "string" || !e.includes("@")) return null; const k = norm(e); if (seen.has(k)) return null; seen.add(k); return k; };
  const departments: Department[] = [];
  for (const d of Array.isArray(o.departments) ? o.departments : []) {
    if (!d || typeof d.id !== "string" || typeof d.name !== "string") continue;
    const head = take(d.head);
    departments.push({ id: d.id, name: d.name, head, managers: (Array.isArray(d.managers) ? d.managers : []).map(take).filter((x): x is string => !!x), members: (Array.isArray(d.members) ? d.members : []).map(take).filter((x): x is string => !!x) });
  }
  return { version: typeof o.version === "number" ? o.version : 0, departments };
}

const cleanName = (doc: DepartmentsDoc, name: string, exceptId?: string) => {
  const n = name.trim().replace(/\s+/g, " ");
  if (!n) throw new DeptError("name_required", "Enter a department name.");
  if (n.length > NAME_MAX) throw new DeptError("name_too_long", `Keep the name under ${NAME_MAX} characters.`);
  if (doc.departments.some((d) => d.id !== exceptId && d.name.toLowerCase() === n.toLowerCase())) throw new DeptError("name_taken", `There is already a department called ${n}.`);
  return n;
};
const find = (doc: DepartmentsDoc, id: string) => {
  const d = doc.departments.find((x) => x.id === id);
  if (!d) throw new DeptError("not_found", "That department no longer exists. Refresh the page.");
  return d;
};
const bump = (doc: DepartmentsDoc): DepartmentsDoc => ({ ...doc, version: doc.version + 1 });
const clone = (doc: DepartmentsDoc): DepartmentsDoc => structuredClone(doc);

export function addDepartment(doc: DepartmentsDoc, id: string, name: string): DepartmentsDoc {
  const n = clone(doc);
  n.departments.push({ id, name: cleanName(n, name), head: null, managers: [], members: [] });
  return bump(n);
}
export function renameDepartment(doc: DepartmentsDoc, id: string, name: string): DepartmentsDoc {
  const n = clone(doc);
  const d = find(n, id);
  d.name = cleanName(n, name, id);
  return bump(n);
}
/** Deleting a department leaves its people in "No department". */
export function deleteDepartment(doc: DepartmentsDoc, id: string): DepartmentsDoc {
  const n = clone(doc);
  find(n, id);
  n.departments = n.departments.filter((d) => d.id !== id);
  return bump(n);
}
const takeOut = (doc: DepartmentsDoc, email: string) => {
  for (const d of doc.departments) {
    if (d.head === email) d.head = null;
    d.managers = d.managers.filter((x) => x !== email);
    d.members = d.members.filter((x) => x !== email);
  }
};
/**
 * Put a person in a department as head, manager or member, or (to = null) in "No department".
 * They leave wherever they were. A new head moves the previous head down to manager (nobody drops off the board).
 */
export function placePerson(doc: DepartmentsDoc, email: string, to: { departmentId: string; as: DeptPlace } | null): DepartmentsDoc {
  const n = clone(doc);
  const e = norm(email);
  if (to && !["head", "manager", "member"].includes(to.as)) throw new DeptError("bad_place", "Pick head, manager or member.");
  const d = to ? find(n, to.departmentId) : null;
  takeOut(n, e);
  if (d && to) {
    if (to.as === "head") { if (d.head) d.managers.unshift(d.head); d.head = e; }
    else if (to.as === "manager") d.managers.push(e);
    else d.members.push(e);
  }
  return bump(n);
}
export function departmentOf(doc: DepartmentsDoc, email: string): { department: Department; as: DeptPlace } | null {
  const e = norm(email);
  for (const d of doc.departments) {
    if (d.head === e) return { department: d, as: "head" };
    if (d.managers.includes(e)) return { department: d, as: "manager" };
    if (d.members.includes(e)) return { department: d, as: "member" };
  }
  return null;
}
