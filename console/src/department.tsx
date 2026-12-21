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

interface DeptList { departments: Array<{ id: string; name: string }>; mine: { id: string; name: string } | null }
const loadList = () => request<DeptList>("GET", "/sapi/departments");

/** Manager pages: "Department: CFO 3" for a manager placed in one, else a menu (All departments / each one). Nothing when there are none. */
export function DepartmentPicker({ className = "" }: { className?: string }) {
  const d = useAsync(loadList, []);
  const value = useDepartment();
  const data = d.data;
  if (!data) return null;
  if (data.mine) return <span className={`inline-flex h-9 items-center gap-1.5 rounded-md border bg-muted/40 px-3 text-sm ${className}`}><Building2 className="h-4 w-4" aria-hidden="true" />{data.mine.name}</span>;
  if (!data.departments.length) return null;
  // A remembered department that was deleted: fall back to all.
  if (value && !data.departments.some((x) => x.id === value)) setTimeout(() => setDepartment(""), 0);
  return (
    <label className={`inline-flex items-center gap-1.5 text-sm ${className}`}>
      <Building2 className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
      <span className="sr-only">Department</span>
      <select className="h-9 rounded-md border bg-background px-2 text-sm" value={data.departments.some((x) => x.id === value) ? value : ""} onChange={(e) => setDepartment(e.target.value)} aria-label="Department">
        <option value="">All departments</option>
        {data.departments.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
      </select>
    </label>
  );
}
