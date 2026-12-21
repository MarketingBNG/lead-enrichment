"use client";
/**
 * The Department filter shared by the manager pages (Today, Allocation, Team report). Remembered in this browser.
 * Report calls add ?department= by themselves (deptParam); the server ignores it for a manager placed in a department.
 */
import { useSyncExternalStore } from "react";
import { Building2 } from "lucide-react";
import { request } from "./api";
import { useAsync } from "./ui";

const KEY = "sos.department";
let current = typeof window !== "undefined" ? window.localStorage.getItem(KEY) ?? "" : "";
const listeners = new Set<() => void>();
export function setDepartment(id: string): void {
  current = id;
  try { if (id) window.localStorage.setItem(KEY, id); else window.localStorage.removeItem(KEY); } catch { /* private mode */ }
  for (const l of listeners) l();
}
/** The chosen department id ("" = all), for useAsync dependency lists. */
export function useDepartment(): string {
  return useSyncExternalStore((cb) => { listeners.add(cb); return () => listeners.delete(cb); }, () => current, () => "");
}
/** "&department=<id>" or "?department=<id>" (or "" for all). */
export const deptParam = (sep: "?" | "&"): string => (current ? `${sep}department=${encodeURIComponent(current)}` : "");

interface DeptList { departments: Array<{ id: string; name: string }>; mine: { id: string; name: string } | null; mineAll?: Array<{ id: string; name: string }> }
const loadList = () => request<DeptList>("GET", "/sapi/departments");

/** Departments the person may pick, and their own (null when in none). */
export function useDepartmentList(): DeptList | undefined {
  return useAsync(loadList, []).data;
}

let mineOnce: Promise<boolean> | null = null;
/**
 * True for a manager placed in a department (company-wide actions are hidden for them); false for everyone else, and while loading.
 * Read once per page load. Salespeople get false (they are refused by the server, and never see these controls anyway).
 */
export function useInDepartment(enabled: boolean): boolean {
  const d = useAsync(() => {
    if (!enabled) return Promise.resolve(false);
    mineOnce ??= loadList().then((r) => !!r.mine, () => false);
    return mineOnce;
  }, [enabled]);
  return d.data === true;
}

/** Manager pages: "Department: CFO 3" for a manager placed in one, else a menu (All departments / each one). Nothing when there are none. */
export function DepartmentPicker({ className = "" }: { className?: string }) {
  const d = useAsync(loadList, []);
  const value = useDepartment();
  const data = d.data;
  if (!data) return null;
  const own = data.mineAll ?? [];
  // A manager in one department: just its name. In several: pick among their own ("All" = all of theirs).
  if (data.mine && own.length < 2) return <span className={`inline-flex h-9 items-center gap-1.5 rounded-md border bg-muted/40 px-3 text-sm ${className}`}><Building2 className="h-4 w-4" aria-hidden="true" />{data.mine.name}</span>;
  const list = data.mine ? own : data.departments;
  if (!list.length) return null;
  // A remembered department that was deleted (or is not theirs): fall back to all.
  if (value && !list.some((x) => x.id === value)) setTimeout(() => setDepartment(""), 0);
  return (
    <label className={`inline-flex items-center gap-1.5 text-sm ${className}`}>
      <Building2 className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
      <span className="sr-only">Department</span>
      <select className="h-9 rounded-md border bg-background px-2 text-sm" value={list.some((x) => x.id === value) ? value : ""} onChange={(e) => setDepartment(e.target.value)} aria-label="Department">
        <option value="">{data.mine ? "All my departments" : "All departments"}</option>
        {list.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
      </select>
    </label>
  );
}
