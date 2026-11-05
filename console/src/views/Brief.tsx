import { useState } from "react";
import { api } from "../api";
import { href } from "../router";
import type { PreCallBrief } from "../types";
import { Badge, Empty, ErrorBox, fmtDate, Loading, useAsync } from "../ui";

export function BriefPage({ type, id }: { type: string; id: string }) {
  const [refresh, setRefresh] = useState(0);
  const b = useAsync<PreCallBrief>(() => api.brief(type, id, refresh > 0), [type, id, refresh]);
  const valid = (type === "lead" || type === "opportunity") && id;
  if (!valid) return <ErrorBox error={new Error("A brief needs a lead or opportunity ID.")} />;

  return (
    <section aria-labelledby="brief-h">
      <div className="page-head">
        <div>
          <p className="small"><a href={href("/queue")}>← My Queue</a></p>
          <h1 id="brief-h">Pre-call brief</h1>
          {b.data && <p className="muted small">Generated {fmtDate(b.data.generatedAt)} · {type} {id}</p>}
        </div>
        <button className="btn btn-sm" onClick={() => setRefresh((r) => r + 1)} disabled={b.loading}>
          {b.loading ? "Refreshing…" : "Refresh brief"}
        </button>
      </div>
      <ErrorBox error={b.error} />
      {b.loading && !b.data ? <Loading label="Building brief" /> : b.data && <BriefBody brief={b.data} />}
    </section>
  );
}

function Section({ n, title, children, label }: { n: number; title: string; children: React.ReactNode; label?: React.ReactNode }) {
  return (
    <section className="card brief-sec" aria-labelledby={`b-${n}`}>
      <h2 id={`b-${n}`} className="h-sm"><span className="sec-n" aria-hidden="true">{n}</span> {title} {label}</h2>
      {children}
    </section>
  );
}

function BriefBody({ brief }: { brief: PreCallBrief }) {
  const { who } = brief;
  return (
    <div className="brief-grid">
      <Section n={1} title="Who">
        <p><strong>{who.name}</strong>{who.role && <>, {who.role}</>} at <strong>{who.company}</strong></p>
        {who.accountOwner && <p className="muted small">Account owner: {who.accountOwner}</p>}
      </Section>
      <Section n={2} title="Why now">
        {brief.whyNow.length ? <ul>{brief.whyNow.map((w, i) => <li key={i}>{w}</li>)}</ul> : <Empty>No timely signals.</Empty>}
      </Section>
      <Section n={3} title="Hypothesis" label={<Badge tone="warn">Hypothesis — AI-generated</Badge>}>
        <p className="prose ai-text">{brief.hypothesis}</p>
      </Section>
      <Section n={4} title="History">
        {brief.history.length ? (
          <ul className="timeline">
            {brief.history.map((h, i) => (
              <li key={i}><time dateTime={h.at}>{fmtDate(h.at)}</time> · {h.type}{h.outcome && <> — {h.outcome}</>}</li>
            ))}
          </ul>
        ) : <Empty>No prior touches.</Empty>}
        {brief.openTasks.length > 0 && (
          <>
            <h3 className="h-xs">Open tasks</h3>
            <ul>{brief.openTasks.map((t, i) => <li key={i}>{t.subject} <span className="muted small">due {fmtDate(t.dueAt)}</span></li>)}</ul>
          </>
        )}
      </Section>
      <Section n={5} title="Opener" label={<Badge tone="warn">Suggested draft — not a script</Badge>}>
        <p className="prose ai-text">{brief.opener}</p>
      </Section>
      <Section n={6} title="Questions" label={brief.provenance.questions === "generated" ? <Badge tone="info">AI-generated</Badge> : <Badge>Playbook</Badge>}>
        <ol>{brief.questions.map((q, i) => <li key={i}>{q}</li>)}</ol>
      </Section>
      <Section n={7} title="Watch-outs">
        {brief.watchOuts.length ? <ul>{brief.watchOuts.map((w, i) => <li key={i}>{w}</li>)}</ul> : <Empty>None flagged.</Empty>}
      </Section>
      <Section n={8} title="Goal for this call">
        <p className="prose"><strong>{brief.goal}</strong></p>
      </Section>
    </div>
  );
}
