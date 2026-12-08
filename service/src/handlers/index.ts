/** Registry: one handler per §7 event type. */
import type { Handler } from "../deps.js";
import type { EventType } from "../schemas/events.js";
import { handle as leadEnriched } from "./lead-enriched.js";
import { handle as leadAssigned } from "./lead-assigned.js";
import { handle as outreachReady } from "./outreach-ready.js";
import { handle as outreachResponse } from "./outreach-response.js";
import { handle as followupDue } from "./followup-due.js";
import { handle as meetingScheduled } from "./meeting-scheduled.js";
import { handle as callCompleted } from "./call-completed.js";
import { handle as stageCandidate } from "./stage-candidate.js";
import { handle as opportunityWon } from "./opportunity-won.js";
import { handle as opportunityLost } from "./opportunity-lost.js";
import { handle as recordStale } from "./record-stale.js";
import { handle as reviewApproved } from "./review-approved.js";
import { handle as reviewRejected } from "./review-rejected.js";
import { handle as crmUpdated } from "./crm-updated.js";
import { handle as enrichmentRequested } from "../enrichment/handler.js";
import { handle as researchRequested } from "../research/handler.js";
import { handleDialerNotify } from "../services/dialer-link.js";

export const registry: Record<EventType, Handler> = {
  "lead.enriched": leadEnriched,
  "lead.assigned": leadAssigned,
  "outreach.ready": outreachReady,
  "outreach.response": outreachResponse,
  "followup.due": followupDue,
  "meeting.scheduled": meetingScheduled,
  "call.completed": callCompleted,
  "opportunity.stage_candidate": stageCandidate,
  "opportunity.won": opportunityWon,
  "opportunity.lost": opportunityLost,
  "record.stale": recordStale,
  "review.approved": reviewApproved,
  "review.rejected": reviewRejected,
  "crm.updated": crmUpdated,
  "enrichment.requested": enrichmentRequested,
  "research.requested": researchRequested,
  "dialer.notify": handleDialerNotify,
};
