import * as React from "react";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { TableHead } from "@/components/ui/table";
import { cn } from "@/lib/utils";

/** Sortable column header (shadcn data-table pattern): click to sort, click again to flip. */
export type SortState = { key: string; dir: "asc" | "desc" } | null;
type Val = string | number | boolean | null | undefined;

export function useSort<T>(rows: T[] | undefined, get: Record<string, (r: T) => Val>, initial: SortState = null) {
  const [sort, setSort] = React.useState<SortState>(initial);
  const sorted = React.useMemo(() => {
    const list = rows ?? [];
    if (!sort || !get[sort.key]) return list;
    const f = get[sort.key]!, m = sort.dir === "asc" ? 1 : -1;
    return [...list].sort((a, b) => {
      const x = f(a), y = f(b);
      const ex = x === undefined || x === null || x === "", ey = y === undefined || y === null || y === "";
      if (ex || ey) return ex && ey ? 0 : ex ? 1 : -1; // blanks always last
      if (typeof x === "number" && typeof y === "number") return (x - y) * m;
      return String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: "base" }) * m;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, sort]);
  const toggle = (key: string) => setSort((s) => (s?.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));
  return { sorted, sort, setSort, toggle };
}

export function SortHead({ label, k, sort, onSort, className, title, align }: {
  label: React.ReactNode; k: string; sort: SortState; onSort: (k: string) => void; className?: string; title?: string; align?: "right";
}) {
  const on = sort?.key === k;
  const Icon = !on ? ArrowUpDown : sort!.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <TableHead scope="col" className={className} title={title} aria-sort={on ? (sort!.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button type="button" onClick={() => onSort(k)}
        className={cn("-mx-1 inline-flex items-center gap-1 rounded-sm px-1 py-0.5 uppercase tracking-wide hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", align === "right" && "flex-row-reverse", on && "text-foreground")}>
        {label}<Icon className={cn("h-3.5 w-3.5 shrink-0", !on && "opacity-50")} aria-hidden="true" />
      </button>
    </TableHead>
  );
}
