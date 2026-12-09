import { useEffect, useRef, useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { api } from "../api";
import { href } from "../router";
import type { PreCallBrief } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, PageHeader, toastError, toastOk, useAsync } from "../ui";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export function BriefPage({ type, id }: { type: string; id: string }) {
  const [refresh, setRefresh] = useState(0);
  const b = useAsync<PreCallBrief>(() => api.brief(type, id, refresh > 0), [type, id, refresh]);
  const valid = (type === "lead" || type === "opportunity") && id;

  // Toast the outcome of a manual refresh (not the first load).
  const pendingRefresh = useRef(false);
  useEffect(() => {
    if (!pendingRefresh.current || b.loading) return;
    pendingRefresh.current = false;
    if (b.error) toastError(b.error, "Could not refresh the brief");
    else toastOk("Brief refreshed");
  }, [b.loading, b.error]);

  if (!valid) return <ErrorBox error={new Error("A brief needs a lead or opportunity ID.")} />;

  return (
    <section aria-labelledby="brief-h">
      <PageHeader
        id="brief-h"
        title="Pre-call brief"
        before={<Button variant="link" asChild className="mb-2 h-auto px-0"><a href={href("/today")}><ArrowLeft /> Today</a></Button>}
      >
        {b.data && <span className="text-xs text-muted-foreground">Generated {fmtDate(b.data.generatedAt)} · {type === "opportunity" ? "Deal" : "Lead"} {id}</span>}
        <Button size="sm" variant="outline" onClick={() => { pendingRefresh.current = true; setRefresh((r) => r + 1); }} disabled={b.loading}>
          <RefreshCw className={b.loading ? "animate-spin" : undefined} />
          {b.loading ? "Refreshing…" : "Refresh brief"}
        </Button>
      </PageHeader>
      <ErrorBox error={b.error} />
      {b.loading && !b.data ? <Loading label="Building brief" rows={8} /> : b.data && <BriefBody brief={b.data} />}
    </section>
  );
}

function Section({ n, title, children, label }: { n: number; title: string; children: React.ReactNode; label?: React.ReactNode }) {
  return (
    <Card aria-labelledby={`b-${n}`} role="region">
      <CardHeader className="pb-3">
        <CardTitle id={`b-${n}`} className="flex flex-wrap items-center gap-2">
          <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-muted text-xs" aria-hidden="true">{n}</span>
          {title} {label}
        </CardTitle>
      </CardHeader>
      <CardContent className="text-sm">{children}</CardContent>
    </Card>
  );
}

const list = "list-disc space-y-1 pl-5";
const aiText = "whitespace-pre-wrap border-l-2 border-dashed border-warning pl-3";

function BriefBody({ brief }: { brief: PreCallBrief }) {
  const { who } = brief;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Section n={1} title="Who">
        <p><strong>{who.name}</strong>{who.role && <>, {who.role}</>} at <strong>{who.company}</strong></p>
        {who.accountOwner && <p className="mt-1 text-xs text-muted-foreground">Account owner: {who.accountOwner}</p>}
      </Section>
      <Section n={2} title="Why now">
        {brief.whyNow.length ? <ul className={list}>{brief.whyNow.map((w, i) => <li key={i}>{w}</li>)}</ul> : <Empty>Nothing recent found that makes now a good time to call.</Empty>}
      </Section>
      <Section n={3} title="Likely need (AI guess)" label={<Badge tone="warn">AI-generated</Badge>}>
        <p className={aiText}>{brief.hypothesis}</p>
      </Section>
      <Section n={4} title="History">
        {brief.history.length ? (
          <ul className={list}>
            {brief.history.map((h, i) => (
              <li key={i}><time dateTime={h.at}>{fmtDate(h.at)}</time> · {h.type}{h.outcome && <> — {h.outcome}</>}</li>
            ))}
          </ul>
        ) : <Empty>No earlier calls or messages.</Empty>}
        {brief.openTasks.length > 0 && (
          <>
            <h3 className="mb-1 mt-3 text-sm font-semibold">Open tasks</h3>
            <ul className={list}>{brief.openTasks.map((t, i) => <li key={i}>{t.subject} <span className="text-xs text-muted-foreground">due {fmtDate(t.dueAt)}</span></li>)}</ul>
          </>
        )}
      </Section>
      <Section n={5} title="Opening line" label={<Badge tone="warn">Suggested draft — not a script</Badge>}>
        <p className={aiText}>{brief.opener}</p>
      </Section>
      <Section n={6} title="Questions" label={brief.provenance.questions === "generated" ? <Badge tone="info">AI-generated</Badge> : <Badge>Standard questions</Badge>}>
        <ol className="list-decimal space-y-1 pl-5">{brief.questions.map((q, i) => <li key={i}>{q}</li>)}</ol>
      </Section>
      <Section n={7} title="Be careful about">
        {brief.watchOuts.length ? <ul className={list}>{brief.watchOuts.map((w, i) => <li key={i}>{w}</li>)}</ul> : <Empty>Nothing to watch out for.</Empty>}
      </Section>
      <Section n={8} title="Goal for this call">
        <p className="whitespace-pre-wrap"><strong>{brief.goal}</strong></p>
      </Section>
    </div>
  );
}
