/**
 * Fireflies GraphQL adapter.
 * Docs: https://docs.fireflies.ai/graphql-api/query/transcript
 *       https://docs.fireflies.ai/graphql-api/query/transcripts
 * Auth: "Authorization: Bearer <api key>". `date` is epoch milliseconds. // VERIFY
 */
import type { MeetingIntel, MeetingIntelPort } from "../../ports/index.js";
import { TransientError } from "../../ports/index.js";

export interface FirefliesOptions { apiKey: string; apiUrl: string; fetch: typeof fetch }

const TRANSCRIPT_QUERY = `query Transcript($id: String!) {
  transcript(id: $id) {
    id title date participants organizer_email transcript_url
    sentences { speaker_name text start_time }
    summary { overview action_items }
  }
}`;
// Same plus the call length (minutes) and the attendees' phone numbers; falls back to TRANSCRIPT_QUERY if Fireflies rejects a field. // VERIFY
const TRANSCRIPT_QUERY_RICH = `query Transcript($id: String!) {
  transcript(id: $id) {
    id title date duration participants organizer_email transcript_url
    meeting_attendees { email phoneNumber }
    sentences { speaker_name text start_time }
    summary { overview action_items }
  }
}`;
// fromDate takes an ISO 8601 DateTime. // VERIFY
const LIST_QUERY = `query Transcripts($fromDate: DateTime, $limit: Int, $skip: Int) {
  transcripts(fromDate: $fromDate, limit: $limit, skip: $skip) { id date }
}`;

type Raw = Record<string, unknown>;

export function mapFirefliesTranscript(t: Raw): MeetingIntel {
  const dateVal = t.date;
  const d = typeof dateVal === "number"
    ? new Date(dateVal)
    : typeof dateVal === "string" ? new Date(/^\d+$/.test(dateVal) ? Number(dateVal) : dateVal) : null;
  const participants = Array.isArray(t.participants) ? (t.participants as unknown[]) : [];
  const emails = new Set<string>();
  for (const p of participants) {
    if (typeof p !== "string") continue;
    for (const part of p.split(",")) {
      const e = part.trim().toLowerCase();
      if (e.includes("@")) emails.add(e);
    }
  }
  const phones = new Set<string>();
  for (const a of Array.isArray(t.meeting_attendees) ? (t.meeting_attendees as unknown[]) : []) {
    if (!a || typeof a !== "object") continue;
    const e = (a as Raw).email, ph = (a as Raw).phoneNumber;
    if (typeof e === "string" && e.includes("@")) emails.add(e.trim().toLowerCase());
    if (typeof ph === "string" && ph.replace(/\D/g, "").length >= 10) phones.add(ph.trim());
  }
  const minutes = typeof t.duration === "number" ? t.duration : Number(t.duration);
  const summary = (t.summary ?? {}) as Raw;
  const ai = summary.action_items;
  const actionItems = Array.isArray(ai)
    ? ai.filter((x): x is string => typeof x === "string")
    : typeof ai === "string"
      ? ai.split("\n").map((s) => s.replace(/^[-*•\s]+/, "").trim()).filter(Boolean)
      : [];
  const sentences = Array.isArray(t.sentences)
    ? (t.sentences as Raw[]).map((s) => ({
        speaker: typeof s.speaker_name === "string" ? s.speaker_name : "Unknown",
        text: typeof s.text === "string" ? s.text : "",
        startSeconds: typeof s.start_time === "number" ? s.start_time : Number(s.start_time) || 0,
      }))
    : [];
  return {
    providerRef: String(t.id),
    title: typeof t.title === "string" ? t.title : "",
    meetingTime: d && !Number.isNaN(d.getTime()) ? d.toISOString() : new Date(0).toISOString(),
    attendeeEmails: [...emails],
    ...(phones.size ? { attendeePhones: [...phones] } : {}),
    ...(Number.isFinite(minutes) && minutes > 0 ? { durationSeconds: Math.round(minutes * 60) } : {}),
    organizerEmail: typeof t.organizer_email === "string" ? t.organizer_email.toLowerCase() : undefined,
    summary: typeof summary.overview === "string" ? summary.overview : "",
    actionItems,
    sentences,
    transcriptUrl: typeof t.transcript_url === "string" ? t.transcript_url : undefined,
  };
}

export function createFireflies(opts: FirefliesOptions): MeetingIntelPort {
  async function gql(query: string, variables: Record<string, unknown>): Promise<Raw> {
    const res = await opts.fetch(opts.apiUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 429 || res.status >= 500) throw new TransientError(`fireflies ${res.status}`);
    const json = (await res.json().catch(() => ({}))) as Raw;
    if (!res.ok) throw new Error(`fireflies ${res.status}: ${JSON.stringify(json).slice(0, 300)}`);
    if (Array.isArray(json.errors) && json.errors.length && !json.data) {
      throw new Error(`fireflies graphql: ${JSON.stringify(json.errors).slice(0, 300)}`);
    }
    return (json.data ?? {}) as Raw;
  }
  return {
    async getMeeting(providerRef) {
      let data: Raw;
      try {
        data = await gql(TRANSCRIPT_QUERY_RICH, { id: providerRef });
      } catch (e) {
        if (e instanceof TransientError) throw e;
        data = await gql(TRANSCRIPT_QUERY, { id: providerRef }); // a field Fireflies does not know: plain query
      }
      const t = data.transcript as Raw | null | undefined;
      return t ? mapFirefliesTranscript(t) : null;
    },
    async listCompletedSince(sinceIso) {
      const ids: string[] = [];
      const limit = 50; // API max per page. // VERIFY
      for (let skip = 0; skip < 5000; skip += limit) {
        const data = await gql(LIST_QUERY, { fromDate: sinceIso, limit, skip });
        const list = Array.isArray(data.transcripts) ? (data.transcripts as Raw[]) : [];
        for (const t of list) if (t && t.id != null) ids.push(String(t.id));
        if (list.length < limit) break;
      }
      return ids;
    },
  };
}
