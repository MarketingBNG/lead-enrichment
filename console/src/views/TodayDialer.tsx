"use client";
/** Start calling: the queue lives in sessionStorage (this tab only). The lead page shows "Lead 3 of 27" with Next / Skip / Stop. */
import { useEffect } from "react";
import { ChevronRight, SkipForward, X } from "lucide-react";
import { navigate } from "../router";
import { Button } from "@/components/ui/button";

const KEY = "so_dialer";

function read(): string[] {
  try { const v = JSON.parse(sessionStorage.getItem(KEY) ?? "null"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; }
}
function write(ids: string[]) { try { if (ids.length) sessionStorage.setItem(KEY, JSON.stringify(ids)); else sessionStorage.removeItem(KEY); } catch { /* storage blocked */ } }

const open = (id: string | undefined) => id && navigate(`/leads/${encodeURIComponent(id)}`);

/** Begin walking the list: first lead opens now. */
export function startCalling(ids: string[]) {
  if (!ids.length) return;
  write(ids);
  open(ids[0]);
}

function stop() { write([]); navigate("/today"); }

/** The bar on the lead page. Renders nothing unless this lead is in the running queue. */
export function DialerBar({ leadId }: { leadId: string }) {
  const ids = read();
  const i = ids.indexOf(leadId);
  const live = i >= 0;
  const go = (list: string[], at: number) => { if (at >= list.length) { write([]); navigate("/today"); return; } write(list); open(list[at]); };
  const next = () => go(ids, i + 1);
  const skip = () => { const list = [...ids.slice(0, i), ...ids.slice(i + 1), leadId]; go(list, i); };
  useEffect(() => {
    if (!live) return;
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || t?.closest("input,textarea,select,[contenteditable=true]")) return;
      if (e.key === "n") { e.preventDefault(); next(); } else if (e.key === "s") { e.preventDefault(); skip(); }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  });
  if (!live) return null;
  const last = i === ids.length - 1;
  return (
    <div role="region" aria-label="Calling queue" className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border bg-secondary px-3 py-2 text-sm">
      <span className="font-medium">Lead {i + 1} of {ids.length}</span>
      <div className="ml-auto flex items-center gap-2">
        {!last && <Button size="sm" variant="outline" onClick={skip} title="Put this lead at the end (key: S)"><SkipForward />Skip</Button>}
        <Button size="sm" onClick={next} title="Next lead (key: N)">{last ? "Finish" : "Next"}<ChevronRight /></Button>
        <Button size="sm" variant="ghost" onClick={stop} aria-label="Stop calling" title="Stop and go back to Today"><X /></Button>
      </div>
    </div>
  );
}

