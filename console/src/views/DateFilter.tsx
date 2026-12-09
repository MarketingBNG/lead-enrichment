import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { DayPicker, type DateRange } from "react-day-picker";
import "react-day-picker/style.css";
import { ChevronDown, X } from "lucide-react";

/** yyyy-mm-dd (India calendar day) <-> local Date at noon (avoids timezone day shifts). */
const toDate = (d?: string) => (d ? new Date(`${d}T12:00:00`) : undefined);
const toDay = (d?: Date) => (d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : undefined);
const short = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });

export interface DatePreset { key: string; label: string; from: string; to: string }

/** Date pill: opens quick presets plus a range calendar. */
export function DateFilter({ from, to, presets, onChange, inline }: {
  from?: string; to?: string; presets: DatePreset[]; onChange: (from?: string, to?: string) => void;
  /** Show the presets and calendar directly (used inside the phone Filters sheet, where a popover cannot be tapped). */
  inline?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const on = !!(from || to);
  const preset = presets.find((p) => p.from === from && p.to === to);
  const label = !on ? "Date added" : preset ? preset.label : from && to && from !== to ? `${short(from)} – ${short(to)}` : !from ? `Up to ${short(to!)}` : !to ? `From ${short(from)}` : short(from);
  const range: DateRange | undefined = on ? { from: toDate(from), to: toDate(to) } : undefined;
  const panel = (afterPreset: () => void) => (
    <>
          <div className="grid grid-cols-3 gap-1 sm:flex sm:w-32 sm:flex-col sm:border-r sm:pr-2">
            {presets.map((p) => (
              <button key={p.key} type="button" onClick={() => { onChange(p.from, p.to); afterPreset(); }}
                className={`rounded-md px-2 py-1 text-left text-sm hover:bg-accent ${preset?.key === p.key ? "bg-accent font-medium" : ""}`}>{p.label}</button>
            ))}
          </div>
          <div className="flex justify-center sm:block"><DayPicker mode="range" selected={range} defaultMonth={toDate(from)} disabled={{ after: new Date() }} weekStartsOn={1}
            onSelect={(r) => onChange(toDay(r?.from), toDay(r?.to ?? r?.from))}
            className="text-sm"
            classNames={{ selected: "font-medium", today: "font-semibold text-primary", chevron: "fill-muted-foreground" }}
            style={{
              ["--rdp-accent-color" as string]: "hsl(var(--primary))", ["--rdp-accent-background-color" as string]: "hsl(var(--primary) / 0.15)",
              ["--rdp-range_middle-color" as string]: "hsl(var(--foreground))", ["--rdp-range_start-color" as string]: "hsl(var(--primary-foreground))", ["--rdp-range_end-color" as string]: "hsl(var(--primary-foreground))",
              ["--rdp-range_start-date-background-color" as string]: "hsl(var(--primary))", ["--rdp-range_end-date-background-color" as string]: "hsl(var(--primary))",
              ["--rdp-day-height" as string]: "34px", ["--rdp-day-width" as string]: "34px", ["--rdp-day_button-height" as string]: "32px", ["--rdp-day_button-width" as string]: "32px",
              ["--rdp-selected-border" as string]: "0", ["--rdp-today-color" as string]: "hsl(var(--primary))",
            }} /></div>
    </>
  );
  if (inline) {
    return (
      <div className="flex flex-col gap-2 rounded-xl border p-2">
        {on && (
          <button type="button" onClick={() => onChange(undefined, undefined)} className="tap-auto self-start rounded-full border border-primary/40 bg-primary/10 px-3 py-1 text-sm font-medium text-primary">
            {label} <X className="ml-1 inline h-3 w-3" aria-hidden="true" /><span className="sr-only">Clear date</span>
          </button>
        )}
        {panel(() => {})}
      </div>
    );
  }
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <span className="inline-flex items-center">
        <Popover.Trigger aria-label="Date added to Zoho"
          className={`inline-flex h-8 items-center gap-1 rounded-full border pl-3 text-sm ${on ? "pr-7" : "pr-3"} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${on ? "border-primary/40 bg-primary/10 font-medium text-primary" : "border-dashed text-muted-foreground hover:text-foreground"}`}>
          {label} {on ? null : <ChevronDown className="h-3.5 w-3.5 opacity-60" aria-hidden="true" />}
        </Popover.Trigger>
        {on && (
          <button type="button" aria-label="Clear date" onClick={() => onChange(undefined, undefined)}
            className="tap-auto -ml-6 mr-1.5 rounded-full p-0.5 text-primary hover:bg-primary/20 max-sm:-my-3.5 max-sm:-ml-[38px] max-sm:-mr-2 max-sm:p-4"><X className="h-3 w-3" /></button>
        )}
      </span>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={6}
          className="z-50 flex w-[calc(100vw-2rem)] flex-col gap-2 rounded-xl border bg-popover p-3 text-popover-foreground shadow-lg sm:w-auto sm:flex-row">
          {panel(() => setOpen(false))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
