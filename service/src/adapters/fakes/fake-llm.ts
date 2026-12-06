/** Deterministic LlmPort fake. Records every call; output is validated with the caller's schema like the real adapter. */
import type { LlmPort, LlmUsage, WebSearchOptions } from "../../ports/index.js";
import type { ResearchLlmData } from "../../schemas/research.js";
import type { BriefLlmOutput } from "../../schemas/brief.js";
import type { DiscoveryExtractionLlmOutput, OutreachDraftLlmOutput } from "../../schemas/llm.js";

export interface LlmCallArgs { task: string; system: string; prompt: string; maxTokens?: number; webSearch?: WebSearchOptions; images?: string[] }
export type LlmResponder = (args: LlmCallArgs) => unknown | Promise<unknown>;
export interface LlmCall extends LlmCallArgs { output?: unknown; error?: string }

/** Thrown when a responder's output does not match the requested schema (mirrors the real adapter after retries). */
export class LlmValidationError extends Error {
  constructor(message: string, public readonly issues: unknown) {
    super(message);
    this.name = "LlmValidationError";
  }
}

const KEYWORDS = /\b(problem|struggl|pain|issue|challenge|manual|slow|cost|budget|need)/i;

/** Splits the prompt into candidate sentences; each one is a verbatim substring of the prompt. */
export function promptSentences(prompt: string): string[] {
  const out: string[] = [];
  for (const rawLine of prompt.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*(\[[^\]]*\]\s*)?([A-Za-z][\w .'-]{0,40}:\s+)?/, "");
    for (const s of line.split(/(?<=[.!?])\s+/)) {
      const t = s.trim();
      if (t.length >= 12 && prompt.includes(t)) out.push(t);
    }
  }
  return out;
}

function pickEvidence(prompt: string): string | null {
  const sentences = promptSentences(prompt);
  return sentences.find((s) => KEYWORDS.test(s)) ?? sentences[0] ?? null;
}

const firstMatch = (prompt: string, re: RegExp): string | undefined => re.exec(prompt)?.[1]?.trim();

export const defaultResponders: Record<string, LlmResponder> = {
  brief: ({ prompt }): BriefLlmOutput => {
    const company = firstMatch(prompt, /company:\s*([^\n]+)/i) ?? "the account";
    return {
      whyNow: [`${company} matches the ICP signals in the record`],
      hypothesis: `${company} may be looking to reduce manual effort in its current process.`.slice(0, 400),
      opener: `Thanks for making time. I would love to understand how ${company} handles this today.`.slice(0, 400),
      questions: [
        "How do you handle this process today?",
        "What would change if it were solved this quarter?",
        "Who else is involved in deciding on this?",
      ],
      watchOuts: ["Do not quote pricing before scope is clear"],
    };
  },
  outreach_draft: ({ prompt }): OutreachDraftLlmOutput => {
    const name = firstMatch(prompt, /first ?name:\s*([^\n]+)/i) ?? "there";
    const company = firstMatch(prompt, /company:\s*([^\n]+)/i) ?? "your team";
    return {
      subject: `Idea for ${company}`.slice(0, 120),
      body: `Hi ${name},\n\nI noticed a few things about ${company} that suggest we could help. Would a short call next week be useful?\n\nBest regards`.slice(0, 1500),
      talkingPoints: [`Relevance to ${company}`],
      riskFlags: [],
    };
  },
  lead_factcheck: ({ prompt }) => {
    const ids = [...prompt.matchAll(/"id":\s*"([^"]+)"/g)].map((m) => m[1]!);
    return { results: ids.map((id) => ({ id, verdict: "confirmed" as const, note: "Demo: confirmed.", sourceUrl: "https://example.com/demo" })) };
  },
  lead_factcheck_strong: ({ prompt }) => {
    const ids = [...prompt.matchAll(/"id":\s*"([^"]+)"/g)].map((m) => m[1]!);
    return { results: ids.map((id) => ({ id, verdict: "confirmed" as const, note: "Demo: confirmed.", sourceUrl: "https://example.com/demo" })) };
  },
  lead_research: ({ prompt }): ResearchLlmData => {
    const title = firstMatch(prompt, /"title":\s*"([^"]*)"/i) ?? "";
    const company = firstMatch(prompt, /"name":\s*"([^"]*)"/i) ?? "the company";
    const country = firstMatch(prompt, /"country":\s*"([^"]*)"/i);
    const dm = /\b(ceo|cfo|founder|owner|director|controller|head of)\b/i.test(title) ? "yes"
      : /\b(intern|assistant|student)\b/i.test(title) ? "unlikely" : "unknown";
    return {
      company: {
        found: true, summary: `${company} is a demo company used in development.`.slice(0, 600), industry: "Software",
        employeeRange: "51-200", hqCountry: country ?? "US", usPresence: country === "India" ? "likely" : "yes", indiaPresence: "likely",
        crossBorderEvidence: ["Demo: India engineering office"], website: null, signals: [], publiclyListed: false,
      },
      poc: { decisionMaker: dm, confirmedTitle: title || null, reasoning: "Demo verdict from the Zoho title.", linkedinFound: false },
      triggers: [],
      financeTeam: { hasFinanceHead: "unknown", financeHeadName: null, note: "Demo: not checked." },
      details: { companyLinkedinUrl: null, foundedYear: "2015", registryId: null, hqAddress: null, usOffice: "Austin, TX", indiaOffice: "Pune, MH",
        publicPhone: null, publicEmail: null, revenueRange: null, funding: null, openFinanceRoles: [], recentNews: [], pocBackground: null },
      outreach: { openingLine: `Noticed ${company} runs teams in the US and India.`, talkingPoints: ["Demo talking point"] },
      contacts: [{ name: "Demo Founder", title: "Founder & CEO", linkedinUrl: null, decisionMaker: "yes", evidence: "Demo: team page", sourceUrl: null }],
      verification: {
        registry: { found: "yes", legalName: `${company} Private Limited`.slice(0, 160), jurisdiction: "India (ROC Bihar; CIN U52219BR2019PTC041234; incorporated 12 March 2019)", status: "active", url: "https://registry.example.org/demo" },
        companySources: ["https://example.com/about", "https://example.org/profile"],
        usPresenceSources: ["https://example.com/contact", "https://example.org/us"], indiaPresenceSources: ["https://example.com/india"],
        pocRoleSources: dm === "yes" ? ["https://example.com/team", "https://example.org/people"] : [],
      },
      sources: [{ url: "https://example.com/demo", note: "demo source" }],
      confidence: "medium",
    };
  },
  discovery_extraction: ({ prompt }): DiscoveryExtractionLlmOutput => {
    const quote = pickEvidence(prompt);
    return {
      fields: quote
        ? [{ field: "problemStatement", value: quote, confidence: "medium", evidence: [{ quote }] }]
        : [{ field: "problemStatement", value: null, confidence: "low", evidence: [] }],
      summary: (quote ? `Discussed: ${quote}` : "No substantive discussion found.").slice(0, 1200),
      actionItems: [],
      stageSignals: { proposalSent: false, demoDone: false, termsDiscussed: false, commitment: false, lostSignal: false },
    };
  },
};

export class FakeLlm implements LlmPort {
  readonly calls: LlmCall[] = [];
  private readonly responders = new Map<string, LlmResponder>(Object.entries(defaultResponders));
  private readonly failures = new Map<string, Error[]>();

  setResponder(task: string, fn: LlmResponder): void { this.responders.set(task, fn); }
  /** The next call for `task` throws `err` (queue; call repeatedly for several failures). */
  failNext(task: string, err: Error): void {
    const q = this.failures.get(task) ?? [];
    q.push(err);
    this.failures.set(task, q);
  }
  callsFor(task: string): LlmCall[] { return this.calls.filter((c) => c.task === task); }

  async structured<T>(args: { task: string; system: string; prompt: string; schema: import("zod").ZodType<T>; maxTokens?: number; webSearch?: WebSearchOptions; onUsage?: (u: LlmUsage) => void; images?: string[] }): Promise<T> {
    const call: LlmCall = { task: args.task, system: args.system, prompt: args.prompt, maxTokens: args.maxTokens, ...(args.webSearch ? { webSearch: args.webSearch } : {}), ...(args.images?.length ? { images: args.images } : {}) };
    this.calls.push(call);
    const err = this.failures.get(args.task)?.shift();
    if (err) { call.error = err.message; throw err; }
    const responder = this.responders.get(args.task);
    if (!responder) {
      const e = new Error(`FakeLlm: no responder for task ${args.task}`);
      call.error = e.message;
      throw e;
    }
    const raw = await responder({ task: args.task, system: args.system, prompt: args.prompt, maxTokens: args.maxTokens });
    const parsed = args.schema.safeParse(raw);
    if (!parsed.success) {
      const e = new LlmValidationError(`FakeLlm: output for ${args.task} failed schema validation`, parsed.error.issues);
      call.error = e.message;
      throw e;
    }
    call.output = parsed.data;
    args.onUsage?.({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, webSearches: 0, requests: 1, model: "fake" });
    return parsed.data;
  }
}
