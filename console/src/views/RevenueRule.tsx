import { useState } from "react";
import { Loader2, Search } from "lucide-react";
import { api } from "../api";
import type { RevenueRulePreview } from "../types";
import { Badge, Empty, toastError } from "../ui";
import { InternalLink } from "../leadLinks";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

const usd = (n: number) => n >= 1_000_000 ? `$${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : `$${Math.round(n / 1000)}k`;

/** Admin: preview of R03, counting only a revenue figure a source states (an AI estimate adds no points and is no Tier A reason). */
export function RevenueRulePage() {
  const [busy, setBusy] = useState(false);
  const [r, setR] = useState<RevenueRulePreview | null>(null);
  const run = async () => {
    setBusy(true);
    try { setR(await api.revenueRulePreview()); }
    catch (e) { toastError(e, "Could not run the preview"); }
    finally { setBusy(false); }
  };
  const moves = r ? Object.entries(r.tierChanges).sort((a, b) => b[1] - a[1]) : [];
  const outcomes = r ? Object.entries(r.outcomeChanges) : [];

  return (
    <section aria-labelledby="revrule-h" className="mb-8">
      <h2 id="revrule-h" className="mb-1 text-lg font-semibold tracking-tight">Revenue rule preview</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        Today a revenue figure the AI only estimated still adds points and can make a lead Tier A. This shows which leads would change
        if only a figure a source states counted. Free: it uses the stored research and changes nothing.
      </p>
      <Card className="grid gap-4 p-4 sm:p-6">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void run()}>
            {busy ? <Loader2 className="animate-spin" /> : <Search />} {r ? "Run again" : "Preview"}
          </Button>
          {r ? <Badge tone={r.ruleOn ? "ok" : "neutral"}>Stated-revenue rule is {r.ruleOn ? "on" : "off"}</Badge> : null}
          {busy ? <span className="text-sm text-muted-foreground">Checking every researched lead; this can take a minute.</span> : null}
        </div>
        {r ? (
          <div className="grid gap-4">
            <p className="text-sm">
              <span className="font-medium">{r.checked} {r.checked === 1 ? "lead has" : "leads have"}</span> a revenue figure no source states
              ({r.byBasis.estimated} estimated by the AI{r.byBasis.notRecorded ? `, ${r.byBasis.notRecorded} from before the source was recorded` : ""}{r.byBasis.unknown ? `, ${r.byBasis.unknown} marked unknown` : ""}).
            </p>
            {moves.length || outcomes.length ? (
              <div className="flex flex-wrap gap-2">
                {moves.map(([k, n]) => <Badge key={k} tone={k.startsWith("A") ? "warn" : "info"}>Tier {k.replace("→", " → ")}: {n}</Badge>)}
                {outcomes.map(([k, n]) => <Badge key={k} tone="danger">{k === "pass→hold" ? "Would be held" : k}: {n}</Badge>)}
              </div>
            ) : <Empty tone="good">No lead would change tier.</Empty>}
            {r.examples.length ? (
              <ul className="grid gap-1.5 text-sm">
                {r.examples.map((x) => (
                  <li key={x.leadId} className="flex flex-wrap items-baseline gap-x-2 break-words">
                    <InternalLink to={`/leads/${encodeURIComponent(x.leadId)}`} className="font-medium underline decoration-dotted underline-offset-4 hover:decoration-solid">{x.company ?? "Lead"}</InternalLink>
                    <span className="text-muted-foreground">{usd(x.revenueUsd)} ({x.basis === "estimated" ? "AI estimate" : x.basis === "unknown" ? "marked unknown" : "source not recorded"})</span>
                    <span>Tier {x.from} → <span className="font-medium">{x.to}</span>{x.outcome === "pass→hold" ? ", would be held" : ""}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {r.examples.length >= 50 ? <p className="text-xs text-muted-foreground">Showing the first 50.</p> : null}
          </div>
        ) : null}
      </Card>
    </section>
  );
}
