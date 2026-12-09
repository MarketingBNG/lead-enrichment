import { useState, type ComponentType, type ReactNode } from "react";
import { AlertTriangle, ArrowRight, Check, Copy, Info, Loader2, Send } from "lucide-react";
import { api } from "../api";
import {
  STAGE_LABELS, type ConversionPayload, type DiscoveryFactsPayload, type ExtractedField, type HandoverPayload,
  type LeadQualityPayload, type OutreachDraftPayload, type ReviewItem, type ReviewKind, type RiskFlag,
  type SendUnknownPayload, type StageSuggestionPayload, type StalePayload,
} from "../types";
import { Badge, ConfidenceBadge, ErrorBox, fmtSeconds, toastError, toastOk } from "../ui";
import { retryEditsOf, type PaneProps } from "./ReviewDetail";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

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

function Field({ id, label, hint, children }: { id?: string; label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

function H3({ children }: { children: ReactNode }) {
  return <h3 className="text-sm font-semibold">{children}</h3>;
}

/* ---------------- outreach_draft ---------------- */
function OutreachPane({ item, children }: PaneProps) {
  const pl = p<OutreachDraftPayload>(item);
  const ed = (item.edits ?? retryEditsOf(item)) as Partial<OutreachDraftPayload>;
  const [subject, setSubject] = useState(ed.subject ?? pl.subject ?? "");
  const [body, setBody] = useState(ed.body ?? pl.body ?? "");
  const [toEmail, setToEmail] = useState(ed.toEmail ?? pl.toEmail ?? "");
  const isEmail = pl.channel === "email";
  const risks = pl.riskFlags ?? [];
  const locked = item.status !== "pending";

  return (
    <div className="space-y-4">
      {risks.length > 0 && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Check this draft before approving: it has risk warnings</AlertTitle>
          <AlertDescription>
            <ul className="mt-1 flex flex-wrap gap-1.5">{risks.map((r) => <li key={r}><Badge tone="danger">{RISK_LABELS[r] ?? r}</Badge></li>)}</ul>
          </AlertDescription>
        </Alert>
      )}
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <Badge tone="info">{pl.channel}</Badge> Outreach step {pl.sequenceStep + 1} ·
        <span className="text-muted-foreground">AI-written draft. Read and edit it, then approve. After approving you will see whether it was sent for you or you need to send it yourself.</span>
      </p>
      {isEmail && (
        <Field id="o-to" label="To">
          <Input id="o-to" type="email" value={toEmail} onChange={(e) => setToEmail(e.target.value)} disabled={locked} />
        </Field>
      )}
      {(isEmail || pl.subject !== undefined) && (
        <Field id="o-subject" label="Subject">
          <Input id="o-subject" value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={120} disabled={locked} />
        </Field>
      )}
      <Field id="o-body" label="Message" hint={<span aria-live="polite">{body.length}/1500</span>}>
        <Textarea id="o-body" rows={14} className="min-h-[16rem]" value={body} onChange={(e) => setBody(e.target.value)} maxLength={1500} disabled={locked} />
      </Field>
      {pl.talkingPoints?.length > 0 && (
        <div className="space-y-1">
          <H3>Talking points</H3>
          <ul className="list-disc space-y-1 pl-5">{pl.talkingPoints.map((t, i) => <li key={i}>{t}</li>)}</ul>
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
        afterApprove: (approved, result) => {
          const r = (result && typeof result === "object" ? result : {}) as { status?: string; error?: string };
          if (r.status === "sent") {
            return <Alert variant="success" role="status"><Check className="h-4 w-4" /><AlertDescription>The system sent this email. Do not send it again by hand.</AlertDescription></Alert>;
          }
          if (r.status === "failed_before_send") {
            return <Alert variant="warning" role="status"><AlertTriangle className="h-4 w-4" /><AlertDescription>Not sent{r.error ? `: ${r.error}` : ""}. A new resend draft is in the queue; approve it to try again.</AlertDescription></Alert>;
          }
          if (r.status === "pending_confirmation") {
            return <Alert variant="warning" role="status"><AlertTriangle className="h-4 w-4" /><AlertDescription>We could not confirm whether this email was sent. Check your mailbox, then answer the "Email send unconfirmed" item in Reviews. Do not send it again until then.</AlertDescription></Alert>;
          }
          return (
            <MarkSent item={approved} channel={pl.channel}
              text={[isEmail && toEmail ? `To: ${toEmail}` : "", subject ? `Subject: ${subject}` : "", body].filter(Boolean).join("\n\n")} />
          );
        },
      })}
    </div>
  );
}

function MarkSent({ item, channel, text }: { item: ReviewItem; channel: OutreachDraftPayload["channel"]; text: string }) {
  const [copied, setCopied] = useState(false);
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [err, setErr] = useState<unknown>();
  if (state === "done") {
    return <Alert variant="success" role="status"><Check className="h-4 w-4" /><AlertDescription>Marked as sent on {channel}. An activity was logged.</AlertDescription></Alert>;
  }
  return (
    <div className="space-y-2">
      <p className="text-sm">Send this yourself on <strong>{channel}</strong>, then record it here.</p>
      <ErrorBox error={err} />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          onClick={async () => {
            try { await navigator.clipboard.writeText(text); setCopied(true); toastOk("Copied to clipboard"); }
            catch (e) { setCopied(false); toastError(e, "Could not copy"); }
          }}
        >{copied ? <Check /> : <Copy />}{copied ? "Copied" : "Copy"}</Button>
        <Button
          disabled={state === "busy"}
          onClick={async () => {
            setState("busy"); setErr(undefined);
            try { await api.markSent(item.id, channel); setState("done"); toastOk("Marked as sent", `Logged on ${channel}.`); }
            catch (e) { setErr(e); setState("idle"); toastError(e, "Could not mark as sent"); }
          }}
        >
          {state === "busy" ? <Loader2 className="animate-spin" /> : <Send />}
          {state === "busy" ? "Saving…" : "Mark sent"}
        </Button>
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
  const retry = retryEditsOf(item) as { fields?: Record<string, unknown>; include?: string[] };
  const retried = retry.fields && typeof retry.fields === "object" ? retry.fields : undefined;
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.field, valueToText(retried && f.field in retried ? retried[f.field] : f.value)])),
  );
  const [include, setInclude] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(fields.map((f) => [f.field, Array.isArray(retry.include) ? retry.include.includes(f.field) : f.value !== null && f.value !== undefined && f.value !== ""])),
  );
  const locked = item.status !== "pending";

  return (
    <div className="space-y-4">
      {pl.proposedConversion && (
        <Alert variant="info" role="note">
          <Info className="h-4 w-4" />
          <AlertDescription><strong>Convert lead:</strong> this discovery call qualifies the lead. A conversion review (Account, Contact and Deal) will follow.</AlertDescription>
        </Alert>
      )}
      {pl.summary?.trim() && (
        <div className="space-y-1">
          <H3>Summary</H3>
          <p className="whitespace-pre-wrap">{pl.summary}</p>
        </div>
      )}
      {pl.actionItems?.length > 0 && (
        <div className="space-y-1">
          <H3>Action items</H3>
          <ul className="list-disc space-y-1 pl-5">{pl.actionItems.map((a, i) => <li key={i}>{a}</li>)}</ul>
        </div>
      )}
      <div className="space-y-1">
        <H3>Extracted facts</H3>
        <p className="text-xs text-muted-foreground">Rows marked "Check this" need you to confirm them before they are saved to the CRM.</p>
      </div>
      <div className="rounded-md border">
        <Table className="max-md:block max-md:[&_tbody]:block max-md:[&_thead]:hidden">
          <TableCaption className="sr-only">Extracted discovery facts</TableCaption>
          <TableHeader>
            <TableRow><TableHead scope="col">Include</TableHead><TableHead scope="col">Field</TableHead><TableHead scope="col">Value</TableHead><TableHead scope="col">Confidence</TableHead><TableHead scope="col">Evidence</TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {fields.map((f) => {
              const id = `f-${f.field}`;
              const label = FIELD_LABELS[f.field] ?? f.field;
              return (
                <TableRow key={f.field} className={cn("max-md:grid max-md:grid-cols-[1.5rem_minmax(0,1fr)] max-md:items-center max-md:gap-x-2 max-md:gap-y-2 max-md:p-3", f.requiresValidation && "bg-warning/10 hover:bg-warning/15")}>
                  <TableCell className={cn("max-md:p-0", f.requiresValidation && "shadow-[inset_4px_0_0_hsl(var(--warning))]")}>
                    <Checkbox
                      id={`${id}-inc`}
                      checked={include[f.field] ?? false}
                      disabled={locked}
                      onCheckedChange={(c) => setInclude((s) => ({ ...s, [f.field]: c === true }))}
                      aria-label={`Include ${label}`}
                    />
                  </TableCell>
                  <TableHead scope="row" className="min-w-[8rem] text-sm font-medium normal-case tracking-normal text-foreground max-md:h-auto max-md:min-w-0 max-md:p-0">
                    <Label htmlFor={id}>{label}</Label>
                    {f.requiresValidation && <div className="mt-1"><Badge tone="warn">Check this</Badge></div>}
                  </TableHead>
                  <TableCell className="min-w-[10rem] max-md:col-span-2 max-md:min-w-0 max-md:p-0">
                    <Textarea
                      id={id}
                      rows={ARRAY_FIELDS.has(f.field) ? 3 : 2}
                      value={values[f.field] ?? ""}
                      disabled={locked}
                      onChange={(e) => setValues((s) => ({ ...s, [f.field]: e.target.value }))}
                      aria-describedby={ARRAY_FIELDS.has(f.field) ? `${id}-hint` : undefined}
                    />
                    {ARRAY_FIELDS.has(f.field) && <div id={`${id}-hint`} className="text-xs text-muted-foreground">One per line</div>}
                  </TableCell>
                  <TableCell className="max-md:col-span-2 max-md:p-0"><ConfidenceBadge value={f.confidence} /></TableCell>
                  <TableCell className="min-w-[14rem] max-w-[22rem] whitespace-normal break-words max-md:col-span-2 max-md:min-w-0 max-md:max-w-none max-md:p-0">
                    {f.evidence?.length ? (
                      <ul className="flex flex-col gap-2 md:min-w-[14rem]">
                        {f.evidence.map((ev, i) => (
                          <li key={i}>
                            <blockquote className="border-l-2 pl-2 italic">“{ev.quote}”</blockquote>
                            <span className="text-xs text-muted-foreground">
                              {ev.speaker ?? "Unknown speaker"}{ev.startSeconds !== undefined && <> · {fmtSeconds(ev.startSeconds)}</>}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : <span className="text-xs text-muted-foreground">No evidence quoted</span>}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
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
    </div>
  );
}

/* ---------------- stage_suggestion ---------------- */
function StagePane({ item, record, children }: PaneProps) {
  const pl = p<StageSuggestionPayload>(item);
  const existing = typeof record?.stageEvidence === "string" ? record.stageEvidence : "";
  const [evidence, setEvidence] = useState<string>(((item.edits ?? retryEditsOf(item)).stageEvidence as string | undefined) ?? (existing || pl.evidence));
  const locked = item.status !== "pending";
  return (
    <div className="space-y-4">
      <p className="flex flex-wrap items-center gap-2 font-semibold">
        <span className="rounded-md border bg-muted px-3 py-1">{pl.from ? STAGE_LABELS[pl.from] ?? pl.from : "No stage"}</span>
        <ArrowRight className="h-4 w-4" aria-hidden="true" /><span className="sr-only"> to </span>
        <span className="rounded-md border border-info bg-info/10 px-3 py-1 text-info">{STAGE_LABELS[pl.to] ?? pl.to}</span>
      </p>
      <p className="text-xs text-muted-foreground">The stage is never changed without your confirmation. Confirming records the stage in Sales OS only. Zoho is read-only, so change the deal there yourself if needed.</p>
      <div className="space-y-1">
        <H3>Why this was suggested</H3>
        <blockquote className="whitespace-pre-wrap border-l-2 pl-3">{pl.evidence}</blockquote>
      </div>
      <Field id="s-ev" label="Stage evidence (kept in Sales OS)">
        <Textarea id="s-ev" rows={4} value={evidence} onChange={(e) => setEvidence(e.target.value)} disabled={locked} />
      </Field>
      {children({
        approveLabel: "Confirm stage change",
        buildEdits: () => (evidence.trim() ? { stageEvidence: evidence.trim() } : "Stage evidence is required to move the stage."),
      })}
    </div>
  );
}

/* ---------------- lead_quality ---------------- */
const REASON_LABELS: Record<LeadQualityPayload["reason"], string> = {
  ambiguous_match: "May be a duplicate of an existing record",
  invalid_record: "Details are missing or wrong",
  adopt_legacy: "Old record that can be brought into Sales OS",
  existing_customer_contact: "Contact at an existing customer",
};
type QualityAction = "create_new" | "merge_into" | "adopt" | "discard";

function LeadQualityPane({ item, children }: PaneProps) {
  const pl = p<LeadQualityPayload>(item);
  const candidates = pl.candidates ?? [];
  const retry = retryEditsOf(item) as { action?: QualityAction; targetId?: string };
  const [action, setAction] = useState<QualityAction>(retry.action ?? (candidates.length ? "merge_into" : "create_new"));
  const [targetId, setTargetId] = useState(typeof retry.targetId === "string" ? retry.targetId : candidates[0]?.id ?? "");
  const locked = item.status !== "pending";
  const needsTarget = action === "merge_into" || action === "adopt";
  const actions: { v: QualityAction; label: string }[] = [
    { v: "create_new", label: "Create a new lead" },
    { v: "merge_into", label: "Merge into an existing record" },
    { v: "adopt", label: "Bring the old record into Sales OS" },
    { v: "discard", label: "Discard (do not create a lead)" },
  ];
  return (
    <div className="space-y-4">
      <p><Badge tone="warn">{REASON_LABELS[pl.reason] ?? pl.reason}</Badge></p>
      {pl.detail && <p className="whitespace-pre-wrap">{pl.detail}</p>}
      <details>
        <summary className="cursor-pointer rounded-sm text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Incoming data</summary>
        <pre className="mt-2 overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">{JSON.stringify(pl.input, null, 2)}</pre>
      </details>
      <fieldset className="space-y-2 rounded-md border p-3" disabled={locked}>
        <legend className="px-1 text-sm font-semibold">Action</legend>
        <RadioGroup value={action} onValueChange={(v) => setAction(v as QualityAction)} disabled={locked} aria-label="Action">
          {actions.map((a) => (
            <div key={a.v} className="flex items-center gap-2">
              <RadioGroupItem value={a.v} id={`qa-${item.id}-${a.v}`} />
              <Label htmlFor={`qa-${item.id}-${a.v}`} className="font-normal">{a.label}</Label>
            </div>
          ))}
        </RadioGroup>
      </fieldset>
      {needsTarget && (
        <fieldset className="space-y-2 rounded-md border p-3" disabled={locked}>
          <legend className="px-1 text-sm font-semibold">Target record</legend>
          {candidates.length === 0 && <p className="text-xs text-muted-foreground">No matching records were found.</p>}
          {candidates.length > 0 && (
            <RadioGroup value={candidates.some((c) => c.id === targetId) ? targetId : ""} onValueChange={setTargetId} disabled={locked} aria-label="Candidate records">
              {candidates.map((c) => (
                <div key={`${c.type}:${c.id}`} className="flex items-center gap-2">
                  <RadioGroupItem value={c.id} id={`qt-${item.id}-${c.id}`} />
                  <Label htmlFor={`qt-${item.id}-${c.id}`} className="font-normal">{c.type} {c.id}</Label>
                </div>
              ))}
            </RadioGroup>
          )}
          <Field id="qt-other" label={<span className="text-xs">Or enter a record ID</span>}>
            <Input id="qt-other" value={targetId} onChange={(e) => setTargetId(e.target.value)} />
          </Field>
        </fieldset>
      )}
      {children({
        approveLabel: "Apply action",
        buildEdits: () => {
          if (needsTarget && !targetId.trim()) return "Choose a target record.";
          return needsTarget ? { action, targetId: targetId.trim() } : { action };
        },
      })}
    </div>
  );
}

/* ---------------- lead_conversion ---------------- */
function ConversionPane({ item, children }: PaneProps) {
  const pl = p<ConversionPayload>(item);
  return (
    <div className="space-y-4">
      <p>Convert lead <strong>{pl.leadId}</strong> into an Account, Contact and Deal named <strong>{pl.dealName}</strong> at the Discovery stage.</p>
      {pl.meetingId && <p className="text-xs text-muted-foreground">Created from a meeting.</p>}
      {children({ approveLabel: "Confirm conversion" })}
    </div>
  );
}

/* ---------------- handover ---------------- */
function HandoverPane({ item, children }: PaneProps) {
  const pl = p<HandoverPayload>(item);
  const retry = retryEditsOf(item) as { checklist?: HandoverPayload["checklist"]; receivingOwnerId?: string };
  const [list, setList] = useState(Array.isArray(retry.checklist) ? retry.checklist : pl.checklist ?? []);
  const [owner, setOwner] = useState(retry.receivingOwnerId ?? pl.receivingOwnerId ?? "");
  const locked = item.status !== "pending";
  const done = list.filter((c) => c.done).length;
  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">Deal {pl.opportunityId}. Confirming moves the Deal to Project In Progress.</p>
      <fieldset className="space-y-2 rounded-md border p-3" disabled={locked}>
        <legend className="px-1 text-sm font-semibold">Checklist ({done}/{list.length})</legend>
        {list.map((c, i) => (
          <div key={i} className="flex items-center gap-2">
            <Checkbox
              id={`ho-${item.id}-${i}`}
              checked={c.done}
              disabled={locked}
              onCheckedChange={(v) => setList((l) => l.map((x, j) => (j === i ? { ...x, done: v === true } : x)))}
            />
            <Label htmlFor={`ho-${item.id}-${i}`} className="font-normal">{c.item}</Label>
          </div>
        ))}
      </fieldset>
      <Field id="h-owner" label="Receiving owner (CRM user ID)">
        <Input id="h-owner" value={owner} onChange={(e) => setOwner(e.target.value)} disabled={locked} />
      </Field>
      {children({
        approveLabel: "Confirm handover complete",
        buildEdits: () => {
          if (!owner.trim()) return "Choose the receiving owner.";
          if (done < list.length) return "Tick every checklist item before confirming the handover.";
          return { checklist: list, receivingOwnerId: owner.trim() };
        },
      })}
    </div>
  );
}

/* ---------------- send_unknown ---------------- */
function SendUnknownPane({ item, children }: PaneProps) {
  const pl = p<SendUnknownPayload>(item);
  return (
    <div className="space-y-4">
      <Alert variant="warning" role="note">
        <AlertTriangle className="h-4 w-4" />
        <AlertDescription>We could not confirm whether this message was sent. Check the mailbox before deciding, so the customer does not get it twice.</AlertDescription>
      </Alert>
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">Draft review</dt><dd className="break-words">{pl.draftReviewId}</dd>
        <dt className="text-muted-foreground">Attempt</dt><dd className="break-words">{pl.attemptId}</dd>
        <dt className="text-muted-foreground">Error</dt><dd className="break-words"><code className="font-mono text-xs">{pl.error}</code></dd>
      </dl>
      {children({
        approveLabel: "It was sent",
        buildEdits: () => ({ outcome: "sent" }),
        rejectLabel: "It was not sent, allow resend",
        defaultRejectNote: "Not sent; allow resend",
      })}
    </div>
  );
}

/* ---------------- stale_escalation ---------------- */
function StalePane({ item, children }: PaneProps) {
  const pl = p<StalePayload>(item);
  return (
    <div className="space-y-4">
      <p>No activity for <strong>{pl.daysSinceActivity} days</strong>. Escalated to the {pl.level}.</p>
      {children({ approveLabel: "Got it, I will follow up", canReject: false })}
    </div>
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
