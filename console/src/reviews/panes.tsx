import { useState, type ComponentType } from "react";
import { api } from "../api";
import {
  STAGE_LABELS, type ConversionPayload, type DiscoveryFactsPayload, type ExtractedField, type HandoverPayload,
  type LeadQualityPayload, type OutreachDraftPayload, type ReviewItem, type ReviewKind, type RiskFlag,
  type SendUnknownPayload, type StageSuggestionPayload, type StalePayload,
} from "../types";
import { Badge, ConfidenceBadge, ErrorBox, fmtSeconds } from "../ui";
import type { PaneProps } from "./ReviewDetail";

const RISK_LABELS: Record<RiskFlag, string> = {
  unverified_claim: "Unverified claim",
  pricing_commitment: "Pricing commitment",
  sensitive_personal_data: "Sensitive personal data",
  aggressive_tone: "Aggressive tone",
  other: "Other risk",
};

const FIELD_LABELS: Record<string, string> = {
  problemStatement: "Problem statement",
  useCase: "Use case",
  currentProcess: "Current process",
  painImpact: "Pain / impact",
  stakeholders: "Stakeholders",
  budgetSignal: "Budget signal",
  timeline: "Timeline",
  objections: "Objections",
  competitorAlternative: "Competitor / alternative",
  nextStep: "Next step",
  nextActionAt: "Next action date",
};

const ARRAY_FIELDS = new Set(["stakeholders", "objections"]);

function p<T>(item: ReviewItem): T {
  return item.payload as unknown as T;
}

/* ---------------- outreach_draft ---------------- */
function OutreachPane({ item, children }: PaneProps) {
  const pl = p<OutreachDraftPayload>(item);
  const ed = (item.edits ?? {}) as Partial<OutreachDraftPayload>;
  const [subject, setSubject] = useState(ed.subject ?? pl.subject ?? "");
  const [body, setBody] = useState(ed.body ?? pl.body ?? "");
  const [toEmail, setToEmail] = useState(ed.toEmail ?? pl.toEmail ?? "");
  const isEmail = pl.channel === "email";
  const risks = pl.riskFlags ?? [];
  const locked = item.status !== "pending";

  return (
    <>
      {risks.length > 0 && (
        <div className="alert alert-danger" role="alert">
          <strong>Review carefully — risk flags raised:</strong>
          <ul className="inline-list">{risks.map((r) => <li key={r}><Badge tone="danger">{RISK_LABELS[r] ?? r}</Badge></li>)}</ul>
        </div>
      )}
      <p className="small">
        <Badge tone="info">{pl.channel}</Badge> Step {pl.sequenceStep + 1} · <span className="muted">AI-generated draft. Sales OS never sends it: approve, copy it into your own mailbox or app, then mark it sent.</span>
      </p>
      {isEmail && (
        <div className="field">
          <label htmlFor="o-to">To</label>
          <input id="o-to" type="email" value={toEmail} onChange={(e) => setToEmail(e.target.value)} disabled={locked} />
        </div>
      )}
      {(isEmail || pl.subject !== undefined) && (
        <div className="field">
          <label htmlFor="o-subject">Subject</label>
          <input id="o-subject" value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={120} disabled={locked} />
        </div>
      )}
      <div className="field">
        <label htmlFor="o-body">Message</label>
        <textarea id="o-body" rows={10} value={body} onChange={(e) => setBody(e.target.value)} maxLength={1500} disabled={locked} />
        <div className="muted small" aria-live="polite">{body.length}/1500</div>
      </div>
      {pl.talkingPoints?.length > 0 && (
        <div className="field">
          <h3 className="h-sm">Talking points</h3>
          <ul>{pl.talkingPoints.map((t, i) => <li key={i}>{t}</li>)}</ul>
        </div>
      )}
      {children({
        approveLabel: "Approve",
        buildEdits: () => {
          if (!body.trim()) return "The message cannot be empty.";
          if (isEmail && !toEmail.trim()) return "An email draft needs a recipient.";
          const edits: Record<string, unknown> = {};
          if (subject !== (pl.subject ?? "")) edits.subject = subject;
          if (body !== pl.body) edits.body = body;
          if (isEmail && toEmail !== (pl.toEmail ?? "")) edits.toEmail = toEmail;
          return Object.keys(edits).length ? edits : undefined;
        },
        afterApprove: (approved) => (
          <MarkSent item={approved} channel={pl.channel}
            text={[isEmail && toEmail ? `To: ${toEmail}` : "", subject ? `Subject: ${subject}` : "", body].filter(Boolean).join("\n\n")} />
        ),
      })}
    </>
  );
}

function MarkSent({ item, channel, text }: { item: ReviewItem; channel: OutreachDraftPayload["channel"]; text: string }) {
  const [copied, setCopied] = useState(false);
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [err, setErr] = useState<unknown>();
  if (state === "done") return <div className="alert alert-ok" role="status">Marked as sent on {channel}. An activity was logged.</div>;
  return (
    <div className="field">
      <p className="small">Send this yourself on <strong>{channel}</strong>, then record it here.</p>
      <ErrorBox error={err} />
      <div className="row">
      <button
        className="btn"
        onClick={async () => {
          try { await navigator.clipboard.writeText(text); setCopied(true); } catch { setCopied(false); }
        }}
      >{copied ? "Copied" : "Copy"}</button>
      <button
        className="btn btn-primary"
        disabled={state === "busy"}
        onClick={async () => {
          setState("busy"); setErr(undefined);
          try { await api.markSent(item.id, channel); setState("done"); }
          catch (e) { setErr(e); setState("idle"); }
        }}
      >
        {state === "busy" ? "Saving…" : "Mark sent"}
      </button>
      </div>
    </div>
  );
}

/* ---------------- discovery_facts ---------------- */
function valueToText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.join("\n");
  return String(v);
}
function textToValue(field: string, t: string): unknown {
  if (ARRAY_FIELDS.has(field)) return t.split("\n").map((s) => s.trim()).filter(Boolean);
  return t;
}

function DiscoveryPane({ item, children }: PaneProps) {
  const pl = p<DiscoveryFactsPayload>(item);
  const fields: ExtractedField[] = pl.fields ?? [];
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.field, valueToText(f.value)])),
  );
  const [include, setInclude] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(fields.map((f) => [f.field, f.value !== null && f.value !== undefined && f.value !== ""])),
  );
  const locked = item.status !== "pending";

  return (
    <>
      {pl.proposedConversion && (
        <div className="alert alert-info" role="note">
          <strong>Convert lead:</strong> this discovery call qualifies the lead. A conversion review (Account, Contact and Deal) will follow.
        </div>
      )}
      <h3 className="h-sm">Summary</h3>
      <p className="prose">{pl.summary}</p>
      {pl.actionItems?.length > 0 && (
        <>
          <h3 className="h-sm">Action items</h3>
          <ul>{pl.actionItems.map((a, i) => <li key={i}>{a}</li>)}</ul>
        </>
      )}
      <h3 className="h-sm">Extracted facts</h3>
      <p className="muted small">Highlighted rows need a human check before they are written to the CRM.</p>
      <div className="table-wrap">
        <table className="table">
          <caption className="sr-only">Extracted discovery facts</caption>
          <thead>
            <tr><th scope="col">Include</th><th scope="col">Field</th><th scope="col">Value</th><th scope="col">Confidence</th><th scope="col">Evidence</th></tr>
          </thead>
          <tbody>
            {fields.map((f) => {
              const id = `f-${f.field}`;
              return (
                <tr key={f.field} className={f.requiresValidation ? "row-validate" : undefined}>
                  <td>
                    <input
                      type="checkbox"
                      id={`${id}-inc`}
                      checked={include[f.field] ?? false}
                      disabled={locked}
                      onChange={(e) => setInclude((s) => ({ ...s, [f.field]: e.target.checked }))}
                      aria-label={`Include ${FIELD_LABELS[f.field] ?? f.field}`}
                    />
                  </td>
                  <th scope="row">
                    <label htmlFor={id}>{FIELD_LABELS[f.field] ?? f.field}</label>
                    {f.requiresValidation && <div><Badge tone="warn">Validate</Badge></div>}
                  </th>
                  <td>
                    <textarea
                      id={id}
                      rows={ARRAY_FIELDS.has(f.field) ? 3 : 2}
                      value={values[f.field] ?? ""}
                      disabled={locked}
                      onChange={(e) => setValues((s) => ({ ...s, [f.field]: e.target.value }))}
                      aria-describedby={ARRAY_FIELDS.has(f.field) ? `${id}-hint` : undefined}
                    />
                    {ARRAY_FIELDS.has(f.field) && <div id={`${id}-hint`} className="muted small">One per line</div>}
                  </td>
                  <td><ConfidenceBadge value={f.confidence} /></td>
                  <td>
                    {f.evidence?.length ? (
                      <ul className="evidence">
                        {f.evidence.map((ev, i) => (
                          <li key={i}>
                            <blockquote>“{ev.quote}”</blockquote>
                            <span className="muted small">
                              {ev.speaker ?? "Unknown speaker"}{ev.startSeconds !== undefined && <> · {fmtSeconds(ev.startSeconds)}</>}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : <span className="muted small">No evidence quoted</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {children({
        approveLabel: "Approve selected facts",
        buildEdits: () => {
          const inc = fields.map((f) => f.field).filter((k) => include[k]);
          const out: Record<string, unknown> = {};
          for (const k of inc) out[k] = textToValue(k, values[k] ?? "");
          return { fields: out, include: inc };
        },
      })}
    </>
  );
}

/* ---------------- stage_suggestion ---------------- */
function StagePane({ item, record, children }: PaneProps) {
  const pl = p<StageSuggestionPayload>(item);
  const existing = typeof record?.stageEvidence === "string" ? record.stageEvidence : "";
  const [evidence, setEvidence] = useState<string>((item.edits?.stageEvidence as string | undefined) ?? (existing || pl.evidence));
  const locked = item.status !== "pending";
  return (
    <>
      <p className="stage-move">
        <span className="stage-chip">{pl.from ? STAGE_LABELS[pl.from] ?? pl.from : "No stage"}</span>
        <span aria-hidden="true"> → </span><span className="sr-only"> to </span>
        <span className="stage-chip stage-chip-to">{STAGE_LABELS[pl.to] ?? pl.to}</span>
      </p>
      <p className="muted small">The stage is never changed without your confirmation. Confirming records the stage in Sales OS only. Zoho is read-only, so change the deal there yourself if needed.</p>
      <h3 className="h-sm">Why this was suggested</h3>
      <blockquote className="prose">{pl.evidence}</blockquote>
      <div className="field">
        <label htmlFor="s-ev">Stage evidence (kept in Sales OS)</label>
        <textarea id="s-ev" rows={4} value={evidence} onChange={(e) => setEvidence(e.target.value)} disabled={locked} />
      </div>
      {children({
        approveLabel: "Confirm stage change",
        buildEdits: () => (evidence.trim() ? { stageEvidence: evidence.trim() } : "Stage evidence is required to move the stage."),
      })}
    </>
  );
}

/* ---------------- lead_quality ---------------- */
const REASON_LABELS: Record<LeadQualityPayload["reason"], string> = {
  ambiguous_match: "Ambiguous match with existing records",
  invalid_record: "Invalid record",
  adopt_legacy: "Legacy record could be adopted",
  existing_customer_contact: "Contact at an existing customer",
};
type QualityAction = "create_new" | "merge_into" | "adopt" | "discard";

function LeadQualityPane({ item, children }: PaneProps) {
  const pl = p<LeadQualityPayload>(item);
  const candidates = pl.candidates ?? [];
  const [action, setAction] = useState<QualityAction>(candidates.length ? "merge_into" : "create_new");
  const [targetId, setTargetId] = useState(candidates[0]?.id ?? "");
  const locked = item.status !== "pending";
  const needsTarget = action === "merge_into" || action === "adopt";
  const actions: { v: QualityAction; label: string }[] = [
    { v: "create_new", label: "Create a new lead" },
    { v: "merge_into", label: "Merge into an existing record" },
    { v: "adopt", label: "Adopt the legacy record into Sales OS" },
    { v: "discard", label: "Discard" },
  ];
  return (
    <>
      <p><Badge tone="warn">{REASON_LABELS[pl.reason] ?? pl.reason}</Badge></p>
      {pl.detail && <p className="prose">{pl.detail}</p>}
      <details>
        <summary>Incoming data</summary>
        <pre className="code">{JSON.stringify(pl.input, null, 2)}</pre>
      </details>
      <fieldset className="field" disabled={locked}>
        <legend>Action</legend>
        {actions.map((a) => (
          <label key={a.v} className="radio">
            <input type="radio" name={`qa-${item.id}`} value={a.v} checked={action === a.v} onChange={() => setAction(a.v)} /> {a.label}
          </label>
        ))}
      </fieldset>
      {needsTarget && (
        <fieldset className="field" disabled={locked}>
          <legend>Target record</legend>
          {candidates.length === 0 && <p className="muted small">No candidates were found.</p>}
          {candidates.map((c) => (
            <label key={`${c.type}:${c.id}`} className="radio">
              <input type="radio" name={`qt-${item.id}`} checked={targetId === c.id} onChange={() => setTargetId(c.id)} /> {c.type} {c.id}
            </label>
          ))}
          <label htmlFor="qt-other" className="small">Or enter a record ID</label>
          <input id="qt-other" value={targetId} onChange={(e) => setTargetId(e.target.value)} />
        </fieldset>
      )}
      {children({
        approveLabel: "Apply action",
        buildEdits: () => {
          if (needsTarget && !targetId.trim()) return "Choose a target record.";
          return needsTarget ? { action, targetId: targetId.trim() } : { action };
        },
      })}
    </>
  );
}

/* ---------------- lead_conversion ---------------- */
function ConversionPane({ item, children }: PaneProps) {
  const pl = p<ConversionPayload>(item);
  return (
    <>
      <p>Convert lead <strong>{pl.leadId}</strong> into an Account, Contact and Deal named <strong>{pl.dealName}</strong> at the Discovery stage.</p>
      {pl.meetingId && <p className="muted small">Triggered by meeting {pl.meetingId}.</p>}
      {children({ approveLabel: "Confirm conversion" })}
    </>
  );
}

/* ---------------- handover ---------------- */
function HandoverPane({ item, children }: PaneProps) {
  const pl = p<HandoverPayload>(item);
  const [list, setList] = useState(pl.checklist ?? []);
  const [owner, setOwner] = useState(pl.receivingOwnerId ?? "");
  const locked = item.status !== "pending";
  const done = list.filter((c) => c.done).length;
  return (
    <>
      <p className="muted small">Deal {pl.opportunityId}. Confirming moves the Deal to Project In Progress.</p>
      <fieldset className="field" disabled={locked}>
        <legend>Checklist ({done}/{list.length})</legend>
        {list.map((c, i) => (
          <label key={i} className="check">
            <input
              type="checkbox"
              checked={c.done}
              onChange={(e) => setList((l) => l.map((x, j) => (j === i ? { ...x, done: e.target.checked } : x)))}
            /> {c.item}
          </label>
        ))}
      </fieldset>
      <div className="field">
        <label htmlFor="h-owner">Receiving owner (CRM user ID)</label>
        <input id="h-owner" value={owner} onChange={(e) => setOwner(e.target.value)} disabled={locked} />
      </div>
      {children({
        approveLabel: "Confirm handover complete",
        buildEdits: () => {
          if (!owner.trim()) return "Choose the receiving owner.";
          if (done < list.length) return "Tick every checklist item before confirming the handover.";
          return { checklist: list, receivingOwnerId: owner.trim() };
        },
      })}
    </>
  );
}

/* ---------------- send_unknown ---------------- */
function SendUnknownPane({ item, children }: PaneProps) {
  const pl = p<SendUnknownPayload>(item);
  return (
    <>
      <div className="alert alert-warn" role="note">
        We could not confirm whether this message was sent. Check the mailbox before deciding, so the customer does not get it twice.
      </div>
      <dl className="dl">
        <dt>Draft review</dt><dd>{pl.draftReviewId}</dd>
        <dt>Attempt</dt><dd>{pl.attemptId}</dd>
        <dt>Error</dt><dd><code>{pl.error}</code></dd>
      </dl>
      {children({
        approveLabel: "It was sent",
        buildEdits: () => ({ outcome: "sent" }),
        rejectLabel: "It was not sent, allow resend",
        defaultRejectNote: "Not sent; allow resend",
      })}
    </>
  );
}

/* ---------------- stale_escalation ---------------- */
function StalePane({ item, children }: PaneProps) {
  const pl = p<StalePayload>(item);
  return (
    <>
      <p>No activity for <strong>{pl.daysSinceActivity} days</strong>. Escalated to the {pl.level}.</p>
      {children({ approveLabel: "Acknowledge", canReject: false })}
    </>
  );
}

export const PANES: Record<ReviewKind, ComponentType<PaneProps>> = {
  outreach_draft: OutreachPane,
  discovery_facts: DiscoveryPane,
  stage_suggestion: StagePane,
  lead_quality: LeadQualityPane,
  lead_conversion: ConversionPane,
  handover: HandoverPane,
  send_unknown: SendUnknownPane,
  stale_escalation: StalePane,
};
