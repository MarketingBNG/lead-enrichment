/** Config schema. All business rules (§19 decisions) live in config/*.yaml, validated here. */
import { z } from "zod";

const Rule = z.object({
  field: z.string(), // dotted path into EnrichedLeadInput / Lead, e.g. "company.employeeCount"
  op: z.enum(["exists", "eq", "neq", "in", "nin", "gte", "lte", "contains_any", "matches"]),
  value: z.unknown().optional(),
});

/**
 * Decision-maker classification of the Zoho title (research gate, Tier 0). Patterns are case-insensitive regexes,
 * tested in this order: notDecisionMaker first (so "Executive Assistant" is junior), then decisionMaker, then influencer.
 * "executive" on its own is a junior title in India; the default pattern keeps "Chief Executive Officer" / "Executive Director".
 */
export const DecisionMakerConfig = z.object({
  notDecisionMakerPatterns: z.array(z.string()).default([
    "\\b(intern|trainee|student|fresher|apprentice|junior|jr\\.?|clerk|receptionist|job ?seeker|looking for)\\b",
    "\\bassistant\\b(?!\\s+(vice president|general manager|director|controller))",
    "\\bassociate\\b(?!\\s+(director|vice president|partner|general manager))",
    "\\bexecutive\\b(?!\\s+(officer|director|vice|chairman|chairperson))",
  ]),
  decisionMakerPatterns: z.array(z.string()).default([
    "\\b(ceo|cfo|coo|cto|cmo|cxo|avp|svp|evp|chief\\b.*\\bofficer)\\b",
    "\\b(founder|co-?founder|owner|proprietor|promoter|partner|president|chairman|chairperson|managing director|md|director|vp|vice president|head of (finance|accounts|accounting|fp&a|tax|operations|business)|finance director|financial controller|controller|treasurer|general manager)\\b",
  ]),
  influencerPatterns: z.array(z.string()).default([
    "\\b(manager|lead|accountant|analyst|consultant|advisor|cpa|chartered accountant|ca|bookkeeper|specialist|coordinator|administrator)\\b",
  ]),
});
export type DecisionMakerConfig = z.infer<typeof DecisionMakerConfig>;

export const IcpConfig = z.object({
  version: z.string(),
  hardGates: z.array(Rule.extend({ name: z.string(), failReason: z.string() })),
  signals: z.array(Rule.extend({ name: z.string(), weight: z.number() })),
  qualifyThreshold: z.number().min(0).max(100),
  priority: z.object({ P1: z.number(), P2: z.number() }), // score >= P1 -> P1, >= P2 -> P2, else P3
  requiredFields: z.array(z.string()),
  decisionMaker: DecisionMakerConfig.prefault({}),
});
export type IcpConfig = z.infer<typeof IcpConfig>;

export const RoutingConfig = z.object({
  strategy: z.enum(["segment_round_robin"]),
  rules: z.array(z.object({ name: z.string(), when: z.array(Rule), poolUserIds: z.array(z.string()) })),
  defaultPoolUserIds: z.array(z.string()),
  respectCapacity: z.boolean().default(true),
});
export type RoutingConfig = z.infer<typeof RoutingConfig>;

export const SlaConfig = z.object({
  timezone: z.string(),
  businessDays: z.array(z.number().int().min(0).max(6)),
  firstTouchBusinessDays: z.number(),
  followUp: z.object({ intervalBusinessDays: z.number(), steps: z.number().int(), channels: z.array(z.enum(["email", "linkedin", "whatsapp", "call"])) }),
  discoveryFollowUpHours: z.number(),
  proposalFollowUpBusinessDays: z.number(),
  staleDays: z.object({ lead: z.number(), opportunity: z.number(), highValueOpportunity: z.number() }),
  highValueAmountUsd: z.number(),
  escalation: z.object({ ownerAfterHours: z.number(), managerAfterHours: z.number() }),
  nextActionMissingGraceHours: z.number(),
});
export type SlaConfig = z.infer<typeof SlaConfig>;

export const PolicyConfig = z.object({
  autoSendEnabled: z.boolean(), // §11 safety rail: must stay false unless explicit policy
  connectedChannels: z.array(z.enum(["email", "linkedin", "whatsapp", "call"])),
  manualChannels: z.array(z.enum(["email", "linkedin", "whatsapp", "call"])),
  extraction: z.object({
    commerciallyImportantFields: z.array(z.string()),
    autoApplyMinConfidence: z.enum(["high", "medium", "low", "never"]),
  }),
  nurtureEligibleLossReasons: z.array(z.string()),
  nurtureReactivationDays: z.number(),
  conversion: z.object({
    trigger: z.enum(["meeting_scheduled_or_engaged"]),
    initialStage: z.literal("discovery"),
    // Zoho requires Closing_Date when a conversion creates a Deal: today + this many days (sla.timezone).
    defaultCloseDays: z.number().int().positive().default(30),
  }),
  collision: z.object({ rerouteOwned: z.literal(false), overwriteHumanValues: z.literal(false), adoptLegacyRequiresOwnerApproval: z.boolean() }),
  transcripts: z.object({ storeRaw: z.boolean(), retentionDays: z.number(), viewerRoles: z.array(z.enum(["salesperson", "manager", "ops_admin"])) }),
  handoverChecklist: z.array(z.string()),
  stageEvidence: z.record(z.string(), z.array(z.string())), // stage -> required canonical fields
});
export type PolicyConfig = z.infer<typeof PolicyConfig>;

/** Canonical -> Zoho mapping (spec §5: identifiers configured, not embedded). */
export const ZohoMapping = z.object({
  modules: z.object({
    lead: z.string(), contact: z.string(), account: z.string(), opportunity: z.string(),
    task: z.string(), event: z.string(), note: z.string(), call: z.string(), conversation: z.string(),
  }),
  leadFields: z.record(z.string(), z.string()),
  contactFields: z.record(z.string(), z.string()),
  accountFields: z.record(z.string(), z.string()),
  opportunityFields: z.record(z.string(), z.string()),
  conversationFields: z.record(z.string(), z.string()),
  leadStatusValues: z.record(z.string(), z.string()), // canonical -> Zoho picklist display value
  legacyLeadStatusMap: z.record(z.string(), z.string().nullable()),
  // N2: which Zoho Lead Status words are in which neutral group (see core/status-groups.ts). Missing groups keep the defaults.
  leadStatusGroups: z.partialRecord(z.enum(["untouched", "unreachable", "followup", "progressing", "dead", "lost", "junk"]), z.array(z.string())).optional(),
  stageValues: z.record(z.string(), z.string()),
  legacyStageMap: z.record(z.string(), z.string().nullable()),
  enumValues: z.record(z.string(), z.record(z.string(), z.string())),
  blueprint: z.object({ enabled: z.boolean(), transitionIds: z.record(z.string(), z.string()) }),
  duplicateCheckFields: z.object({ lead: z.array(z.string()), contact: z.array(z.string()), account: z.array(z.string()) }),
});
export type ZohoMapping = z.infer<typeof ZohoMapping>;

export const PlaybookConfig = z.object({
  stageGoals: z.record(z.string(), z.string()),
  questionBank: z.record(z.string(), z.array(z.string())),
  valueProps: z.array(z.string()),
  senderSignature: z.string(),
});
export type PlaybookConfig = z.infer<typeof PlaybookConfig>;

export const UsersConfig = z.object({
  defaultRole: z.enum(["salesperson", "manager", "ops_admin"]).default("salesperson"),
});
export type UsersConfig = z.infer<typeof UsersConfig>;

export const EnrichmentConfig = z.object({
  /** Leads page Owner filter lists only Zoho users with these profiles (the business development team). Empty = everyone. */
  ownerFilterProfiles: z.array(z.string()).default(["Sales Team", "Sales Manager Access"]),
  providers: z.array(z.enum(["apollo", "clay"])).default(["apollo", "clay"]),
  /** Existing leads per provider per UTC day (backfill job). */
  backfillDailyCap: z.number().int().min(0).default(50),
  /** New leads per provider per UTC day. */
  newLeadDailyCap: z.number().int().min(0).default(100),
  /** Console "Enrich" requests per provider per UTC day. */
  onDemandDailyCap: z.number().int().min(0).default(25),
  /** Console "Enrich" requests per user per provider per UTC day (inside onDemandDailyCap). */
  onDemandPerUserDailyCap: z.number().int().min(0).default(10),
  /** A forced re-enrich still needs this many hours since the lead's last attempt. */
  forceMinHours: z.number().int().min(24).default(72),
  refreshDays: z.number().int().min(0).default(90),
  /** Raw Zoho Lead_Status values never enriched (converted leads are excluded too). */
  excludedStatuses: z.array(z.string()).default(["Dead Lead", "Lead Lost", "Looking For Job", "Junk Lead"]),
  /** When non-empty, ONLY leads with one of these raw Zoho Lead_Status values (or no status yet) are researched/enriched. */
  includedStatuses: z.array(z.string()).default([]),
  apollo: z.object({
    revealPersonalEmails: z.boolean().default(false),
    revealPhone: z.boolean().default(false),
    /** Legacy People Search pull (apolloPoll job). Off by default. */
    searchPullEnabled: z.boolean().default(false),
  }).prefault({}),
  clay: z.object({ enabled: z.boolean().default(true) }).prefault({}),
  /**
   * waterfall: only the first active provider (config order, i.e. Apollo) is called; the next one (Clay) runs only when
   * it returned not_found or the merged profile still lacks a clayIfMissing field. all: every provider at once (legacy).
   */
  providerStrategy: z.enum(["waterfall", "all"]).default("waterfall"),
  /** Skip paid enrichment after a research pass when the lead already gave a work email on its company's domain. */
  skipWhenWorkEmail: z.boolean().default(false),
  clayIfMissing: z.array(z.enum(["personalEmail", "email", "title", "seniority", "linkedinUrl", "phone", "employeeCount", "industry", "companyDomain", "companyCountry", "companyRevenue", "technologies"]))
    .default(["personalEmail", "email"]),
  /** Research-first gate: nothing is sent to Apollo/Clay until a lead passes (or a human clicks "Enrich anyway"). */
  gate: z.object({
    enabled: z.boolean().default(true),
    /** icp-rules score computed from Zoho + research facts, before any credit is spent. */
    minPreScore: z.number().min(0).max(100).default(40),
    requireDecisionMaker: z.boolean().default(true),
    /** Title missing/unclassifiable and research could not verify the role. */
    treatUnknownDmAs: z.enum(["hold", "pass"]).default("hold"),
    /** Finance managers / accountants often run the evaluation for a fractional CFO. */
    treatInfluencerAs: z.enum(["hold", "pass"]).default("pass"),
    /** icp hard gates whose failure holds the lead (others are informational before enrichment). */
    holdOnFailedGates: z.array(z.string()).default(["not_job_seeker"]),
    /** Hold companies larger than this (Zoho count, else research range midpoint). They have in-house finance teams. 0 = off. */
    maxEmployees: z.number().int().min(0).default(1000),
    /** Pre-score bonus per buying trigger found by research (funding, finance hiring, expansion...), capped. */
    triggerBonus: z.number().int().min(0).max(50).default(5),
    maxTriggerBonus: z.number().int().min(0).max(50).default(15),
    /** Pre-score bonus when research finds no finance head (CFO/VP Finance/Controller): they need us. */
    noFinanceHeadBonus: z.number().int().min(0).max(50).default(5),
    /** Extra pre-score when research finds the company is expanding into the US (our core client). */
    usExpansionBonus: z.number().int().min(0).max(50).default(15),
    /** Company found but its size is unknown (common for small Indian firms): give this partial size credit instead of 0. */
    unknownSizeCredit: z.number().int().min(0).max(30).default(15),
    /** Bundled / multi-service ask ("All of the above", "Complete Setup", 2+ services): strongest convert sign. */
    bundledAskBonus: z.number().int().min(0).max(50).default(20),
    /** Research shows an investor or funding requirement driving the structure. */
    investorBonus: z.number().int().min(0).max(50).default(15),
    /** Only the form reason says "Easier access to funding". */
    fundingReasonBonus: z.number().int().min(0).max(50).default(5),
    /** Form timeline "Immediately" / "within 30 days". */
    timelineSoonBonus: z.number().int().min(0).max(50).default(15),
    /** Zoho Lead Source is a referral ("Ref by AA"). */
    referralBonus: z.number().int().min(0).max(50).default(20),
    /** Research finds a US/India filing gap (ODI/FEMA, 5472/1120, overdue returns, nexus, BE-13). */
    complianceGapBonus: z.number().int().min(0).max(50).default(5),
    /** Annual revenue (USD) that counts as a strong Tier A reason: a big company (Rs 10 Cr+). */
    strongRevenueUsd: z.number().min(0).default(1_200_000),
    /** Only a revenue figure a source states counts for revenue points and the "big company" Tier A reason (R03). Off: AI estimates count too. */
    revenueStatedOnly: z.boolean().default(false),
    /**
     * Decision-maker rules of 8 Dec 2026, each off until measured (POST /research/gate-preview):
     *   otherDmRelease: the contact is not (or not known to be) a decision maker, but one is confirmed at the company (Apollo's
     *     free search at the company's website, or the company's own site): no role hold; Tier A when that person has 2 sources.
     *   strongCompanyFindDm: role unknown, nobody found, but the lead is Tier A on everything else: top of Tier B
     *     ("Strong company: find the decision maker") instead of a person's check.
     *   roleOneSolidSource: for Tier A, one solid source for the contact's role (own-domain email, owner on own site,
     *     Apollo / People Data Labs / Clay title) is enough; otherwise 2.
     *   bigEmployerGuard: a contact at a big employer (listed, bigEmployerEmployees+ staff or bigEmployerRevenueUsd+ revenue)
     *     who is not a confirmed decision maker is an employee, not our buyer: the employer's revenue adds nothing, other
     *     people there release nothing, and a person checks the lead.
     *   consistencyCheck: research that contradicts itself (company "found" while its summary says it was not; a decision
     *     maker whose confirmed title is junior; Tier A with no source) goes to a person.
     */
    otherDmRelease: z.boolean().default(false),
    strongCompanyFindDm: z.boolean().default(false),
    roleOneSolidSource: z.boolean().default(false),
    bigEmployerGuard: z.boolean().default(false),
    bigEmployerEmployees: z.number().int().min(1).default(1000),
    bigEmployerRevenueUsd: z.number().min(0).default(100_000_000),
    consistencyCheck: z.boolean().default(false),
    /**
     * Old news is not a buying reason (9 Dec 2026: 20 of 26 Ready leads whose tier rested on news had no event from the last
     * 12 months). On: a trigger dated more than 12 months before the decision adds no points and is no Tier A reason,
     * "finance leadership change" needs a finance role in it, and a trigger whose own text denies it ("Not a US expansion",
     * "role is India-based, not US") is ignored. Undated ones still count (research since 9 Dec dates every event).
     * A compliance gap stands until fixed, so its date does not matter.
     */
    freshTriggersOnly: z.boolean().default(false),
    /** Points by Zoho Lead_Source (regex, case-insensitive; first match wins). Learned from converted leads since Jan 2024 (base 3.6%). */
    leadSourcePoints: z.array(z.object({ pattern: z.string(), points: z.number().int().min(-50).max(50) })).default([
      { pattern: "^whatsapp$", points: 5 },            // 9% converted
      { pattern: "^landing page$", points: 5 },        // 6.4%
      { pattern: "trademark|bng us incorp", points: -10 }, // 0-0.2%
      { pattern: "incorporation linke?d ?in|^whatsapp - usaindiacfo$", points: -5 }, // ~1-1.4%
    ]),
    /** Zoho Lead_Source patterns (regex, case-insensitive) for services we do not sell (trademark filings, job applicants
     *  from hiring ads): held as "Not our service" before any paid research, shown in their own tab, not under Held. */
    offServiceSources: z.array(z.string()).default(["trademark", "^hiring"]),
    /** Leads that asked for a US company / US market pass without the score and company-found checks (no auto enrichment). */
    incorporationTrack: z.boolean().default(true),
    /** Hold a proprietorship/partnership that sells only in India with no US link or US plans (local shop, clinic, travel agent). */
    holdLocalIndiaOnly: z.boolean().default(true),
    /** Lead email on a company domain (not free mail): 8.4% converted vs 3.1% for free mail. */
    corporateEmailBonus: z.number().int().min(0).max(50).default(5),
    /** Points by annual revenue (stated, or estimated by research unless revenueStatedOnly): the highest band reached counts. */
    revenueBands: z.array(z.object({ minUsd: z.number().min(0), points: z.number().int().min(-50).max(50) })).default([
      { minUsd: 150_000, points: 5 }, { minUsd: 1_000_000, points: 10 }, { minUsd: 5_000_000, points: 15 },
    ]),
    /** Research finds the company hiring for US roles. */
    usHiringBonus: z.number().int().min(0).max(50).default(10),
    /** Form timeline "Exploring only" (subtracted). */
    exploringPenalty: z.number().int().min(0).max(50).default(15),
    /** Idea / pre-revenue stage or no website, and no company domain (subtracted). */
    ideaStagePenalty: z.number().int().min(0).max(50).default(10),
    /** Hold companies research finds are publicly listed. */
    holdPublicCompanies: z.boolean().default(true),
    /** Hold when research finds clear evidence of no US presence ("no"; "unknown" passes) and Zoho does not say the lead is in the US. */
    requireUsPresence: z.boolean().default(true),
    /** Hold when US presence is unknown and research found no cross-border evidence or US-expansion sign. */
    requireUsLink: z.boolean().default(true),
    /** Facts need 2+ independent sites (or a registry record); a "yes" with one source becomes "likely". */
    twoSourceRule: z.boolean().default(true),
    /** A lead that would pass but whose research is low-confidence is held as "needs_review" for a person to check. */
    reviewLowConfidence: z.boolean().default(true),
    /** Role unknown but the company scores at least this: send to a person ("needs_review") instead of a plain hold. 0 = off. */
    reviewUnknownRoleAtScore: z.number().int().min(0).max(100).default(70),
    freeMailDomains: z.array(z.string()).default([
      "gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.in", "yahoo.in", "ymail.com", "hotmail.com", "outlook.com",
      "live.com", "msn.com", "icloud.com", "me.com", "aol.com", "protonmail.com", "proton.me", "rediffmail.com", "rediff.com",
      "zohomail.com", "zoho.com", "yandex.com", "mail.com", "gmx.com",
      // Typos of free mail (gamil.com) and other free providers: not a company's domain.
      "gamil.com", "gmial.com", "gmai.com", "gmal.com", "gmaill.com", "gmail.co", "gmail.con", "gmail.cm", "gmail.in", "gnail.com",
      "yahoo.co", "yaho.com", "yahooo.com", "hotmial.com", "hotmail.co", "hotmai.com", "outlok.com", "outlook.co",
      "email.com", "workmail.com", "inbox.com", "tutanota.com", "fastmail.com", "hey.com",
    ]),
  }).prefault({}),
  /** Claude + web search per lead, before enrichment. Caps are per UTC day per reason (credits provider "research"). */
  research: z.object({
    enabled: z.boolean().default(true),
    newLeadDailyCap: z.number().int().min(0).default(25),
    backfillDailyCap: z.number().int().min(0).default(10),
    onDemandDailyCap: z.number().int().min(0).default(10),
    /** Hard ceiling per calendar month (UTC), all reasons together. Sonnet ~$0.12/lead, Opus ~$0.22/lead. */
    monthlyCap: z.number().int().min(0).default(450),
    /** Part of monthlyCap that only new and on-demand leads may spend: backfill stops at monthlyCap - this, so a backlog cannot starve new leads late in the month. 0 = no reserve. */
    monthlyReserveForNew: z.number().int().min(0).default(0),
    /** Shown on the dashboard next to the estimated AI spend (display only; monthlyCap is the hard stop). */
    monthlyBudgetUsd: z.number().min(0).default(150),
    refreshDays: z.number().int().min(0).default(90),
    /** Server-side web searches per lead (bounded by the API). */
    maxWebSearches: z.number().int().min(0).max(10).default(6),
    /** Second AI pass that re-verifies a would-pass lead's key claims before any Apollo credit (~$0.02-0.04). */
    factCheck: z.object({
      enabled: z.boolean().default(true),
      /** Which AI does the fact check: claude (default) or gemini (needs GEMINI_API_KEY; falls back to claude without it). */
      provider: z.enum(["claude", "gemini"]).default("claude"),
      maxWebSearches: z.number().int().min(1).max(6).default(3),
      /** Weekly audit: fact check this many random researched leads from the last 7 days (0 = off). */
      weeklyAuditSample: z.number().int().min(0).max(100).default(20),
    }).prefault({}),
    /** Recent news from Gemini (needs GEMINI_API_KEY and the fact check on): events from the last 12 months, each kept only if its page checks out. */
    freshNews: z.object({
      enabled: z.boolean().default(false),
      maxWebSearches: z.number().int().min(1).max(8).default(5),
    }).prefault({}),
    /** Find other decision makers at the company: Claude (web) + Apollo People Search (FREE, no credits). */
    findDecisionMakers: z.object({
      enabled: z.boolean().default(true),
      apolloSeniorities: z.array(z.string()).default(["owner", "founder", "c_suite", "partner", "vp", "head", "director"]),
      maxApolloResults: z.number().int().min(0).max(25).default(10),
    }).prefault({}),
    /** Anthropic server tool type. web_search_20260209 needs a newer SDK (see adapters/llm/anthropic.ts). */
    webSearchTool: z.string().default("web_search_20250305"),
    blockedDomains: z.array(z.string()).default([]),
    industryOptions: z.array(z.string()).default([
      "Software", "Information Technology", "IT Services", "SaaS", "E-commerce", "Manufacturing", "Professional Services",
      "Healthcare", "Financial Services", "Logistics", "Gaming", "Media", "EdTech", "Artificial Intelligence",
      "Investment / Venture Capital", "Other",
    ]),
  }).prefault({}),
  /**
   * Local copy of the Zoho leads (Postgres table zoho_leads), refreshed by the leadMirrorSync job. The Leads page lists,
   * filters and counts from it instead of reading Zoho live. Zoho stays read-only. enabled=false: always read Zoho live.
   */
  leadMirror: z.object({
    enabled: z.boolean().default(true),
    /** Leads per Zoho read while syncing (COQL allows at most 200 per call). */
    pageSize: z.number().int().min(1).max(200).default(200),
    /** Zoho reads per time window; a window ends before the COQL offset ceiling, the next one starts at the last timestamp read. */
    windowPages: z.number().int().min(1).max(10).default(10),
    /** Each incremental sync re-reads leads modified this many minutes before the newest one already copied (late commits). */
    overlapMinutes: z.number().int().min(0).default(5),
    /** A full pass (reads every lead, removes the ones deleted in Zoho) runs when the last one is older than this. */
    reconcileHours: z.number().min(1).default(24),
    /** A full pass that failed (or left the copy incomplete) is tried again after this many minutes, not at every sync tick. */
    reconcileRetryMinutes: z.number().min(1).default(60),
    /** The Leads page falls back to reading Zoho live when the last successful sync is older than this. */
    maxStaleMinutes: z.number().min(1).default(10),
    /** A full pass never removes more than this share of the copied leads (a Zoho outage must not wipe the copy). */
    maxDeleteShare: z.number().min(0).max(1).default(0.2),
  }).prefault({}),
});
export type EnrichmentConfig = z.infer<typeof EnrichmentConfig>;

export const AppConfig = z.object({
  icp: IcpConfig,
  routing: RoutingConfig,
  sla: SlaConfig,
  policy: PolicyConfig,
  zoho: ZohoMapping,
  playbook: PlaybookConfig,
  users: UsersConfig.prefault({}),
  enrichment: EnrichmentConfig.prefault({}),
});
export type AppConfig = z.infer<typeof AppConfig>;

export const DEFAULT_SESSION_SECRET = "dev-only-session-secret-change-me";

/**
 * The CRMs Sales OS can connect to. Zoho is the only adapter today. To add one: write its adapter under adapters/<name>/,
 * add it here, and add its entry to CRM_ADAPTERS in container.ts and CRM_MAPPING in config/load.ts. It also needs its own
 * settings (keys) in EnvConfig and its own mapping type: those two are still shaped for Zoho only.
 */
export const CRM_PROVIDERS = ["zoho"] as const;
export type CrmProvider = (typeof CRM_PROVIDERS)[number];
/** The name of each CRM as shown to people. */
export const CRM_LABEL: Record<CrmProvider, string> = { zoho: "Zoho CRM" };

function isLocalUrl(u: string): boolean {
  try {
    const h = new URL(u).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
  } catch { return false; }
}

export const EnvConfig = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(8080),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:8080"),
  DATABASE_URL: z.string().optional(),
  STORE: z.enum(["memory", "postgres"]).default("memory"),
  CONFIG_DIR: z.string().default("../config"),
  WORKFLOW_VERSION: z.string().default("0.1.0"),
  SESSION_SECRET: z.string().min(16).default(DEFAULT_SESSION_SECRET),
  // Dev-login and the session-cookie fallback exist only when this is explicitly "true" (never in production).
  ENABLE_DEV_LOGIN: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  // HMAC secret shared with the Next.js console proxy (x-auth-sig). Required in production.
  SERVICE_SHARED_SECRET: z.string().min(16).optional(),
  // Console access (comma-separated, case-insensitive). Never committed; ALLOWED_EMAIL_DOMAINS is required in production.
  ALLOWED_EMAIL_DOMAINS: z.string().optional(),
  MANAGER_EMAILS: z.string().optional(),
  OPS_ADMIN_EMAILS: z.string().optional(),
  // Console sign-in for ops admins only (default on, 9 Dec 2026). Set "false" to let every allowed user back in.
  ADMIN_ONLY_ACCESS: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  // Non-admins still let in while ADMIN_ONLY_ACCESS is on (comma-separated).
  ADMIN_ONLY_ALLOW_EMAILS: z.string().default("sadhana@usaindiacfo.com,nafis@usaindiacfo.com"),
  // CRM
  // Which CRM is connected (see CRM_PROVIDERS). Blank counts as not set.
  CRM_PROVIDER: z.preprocess((v) => (typeof v === "string" && v.trim() ? v.trim().toLowerCase() : undefined), z.enum(CRM_PROVIDERS).default("zoho")),
  // Read-only mode (the default when neither is set): Sales OS never writes to the CRM; all writes go to the local overlay store.
  // CRM_READ_ONLY is the name to use; ZOHO_READ_ONLY is the older name for the same switch and keeps working.
  CRM_READ_ONLY: z.enum(["true", "false"]).optional(),
  ZOHO_READ_ONLY: z.enum(["true", "false"]).optional(),
  // Zoho
  ZOHO_ACCOUNTS_URL: z.string().default("https://accounts.zoho.com"),
  ZOHO_API_DOMAIN: z.string().default("https://www.zohoapis.com"),
  ZOHO_CLIENT_ID: z.string().optional(),
  ZOHO_CLIENT_SECRET: z.string().optional(),
  ZOHO_REFRESH_TOKEN: z.string().optional(),
  ZOHO_WEBHOOK_TOKEN: z.string().optional(),
  // Zoho People, attendance only and read only (scope ZohoPeople.attendance.READ, made by a People admin). Its own token; the client defaults to the CRM one.
  ZOHO_PEOPLE_REFRESH_TOKEN: z.string().optional(),
  ZOHO_PEOPLE_CLIENT_ID: z.string().optional(),
  ZOHO_PEOPLE_CLIENT_SECRET: z.string().optional(),
  // With this set (https://<console host>/zoho-people/callback) an admin connects Zoho People with a button; no token is needed here.
  ZOHO_PEOPLE_REDIRECT_URI: z.string().optional(),
  // Default: the same Zoho region as ZOHO_ACCOUNTS_URL.
  ZOHO_PEOPLE_BASE_URL: z.string().optional(),
  // Providers
  APOLLO_API_KEY: z.string().optional(),
  APOLLO_BASE_URL: z.string().default("https://api.apollo.io"),
  CLAY_WEBHOOK_SECRET: z.string().optional(),
  // Clay enrichment table: the webhook source URL rows are POSTed to, and its optional auth token.
  CLAY_TABLE_WEBHOOK_URL: z.string().optional(),
  CLAY_TABLE_WEBHOOK_TOKEN: z.string().optional(),
  // Clay Public API key (research/clay.ts): search only, no credits; results count against the plan's quota. Off when missing.
  CLAY_API_KEY: z.string().optional(),
  /** Most held leads looked up in Clay per UTC day (each lookup is 1-2 searches, at most 4 results). 0 turns Clay lookups off. */
  CLAY_DAILY_LEADS: z.coerce.number().int().min(0).default(200),
  /** Clay lookups stop while the plan's remaining search results for the period are below this (free plan: 100 per 30 days). */
  CLAY_MIN_QUOTA: z.coerce.number().int().min(0).default(50),
  // People Data Labs (job title by name + company for leads whose role is unknown; free plan ~100 matches a month).
  PDL_API_KEY: z.string().optional(),
  /** Most PDL matches used per calendar month (the free plan has ~100). 0 turns it off. */
  PDL_MONTHLY_CAP: z.coerce.number().int().min(0).default(90),
  /** Held leads the daily PDL step looks up (research/pdl-daily.ts). 0 turns the step off. */
  PDL_DAILY_LEADS: z.coerce.number().int().min(0).default(10),
  /** Most AI job checks a day (research/job-check.ts: does the contact still work at the lead's company? ~2-3 cents each). 0 = off. */
  JOB_CHECK_DAILY_CAP: z.coerce.number().int().min(0).default(10),
  /** Connected-mailbox email for the lead tracker (read-only). "none" (default): no mailbox is read and the sync job is off. */
  MAILBOX_PROVIDER: z.enum(["none", "gmail", "gmail_oauth"]).default("none"),
  /** gmail_oauth only: the Google OAuth client (web application, user type Internal) and its redirect address (the console's /mailbox/callback page). */
  GMAIL_OAUTH_CLIENT_ID: z.string().optional(),
  GMAIL_OAUTH_CLIENT_SECRET: z.string().optional(),
  GMAIL_OAUTH_REDIRECT_URI: z.string().optional(),
  /** gmail_oauth only: 32 random bytes, base64, that encrypt the stored refresh tokens. A secret: keep it outside the database. */
  MAILBOX_TOKEN_KEY: z.string().optional(),
  /** gmail_oauth only: comma-separated domains a connected mailbox must be in (e.g. usaindiacfo.com). */
  MAILBOX_ALLOWED_DOMAINS: z.string().optional(),
  /** gmail_oauth only: revoke at Google on disconnect (default true). A Google revoke removes ALL of that person's grants to the Google Cloud project. */
  MAILBOX_REVOKE_ON_DISCONNECT: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  /** Optional: the console's Google sign-in client id, only to warn when the mailbox client shares its Google Cloud project. */
  AUTH_GOOGLE_ID: z.string().optional(),
  /** Gmail only: the service account JSON key (domain-wide delegation, gmail.metadata scope). A secret: never logged. */
  GMAIL_SERVICE_ACCOUNT_JSON: z.string().optional(),
  /** Gmail only: comma-separated salesperson mailboxes to read. */
  GMAIL_MAILBOXES: z.string().optional(),
  FIREFLIES_API_KEY: z.string().optional(),
  FIREFLIES_API_URL: z.string().default("https://api.fireflies.ai/graphql"),
  FIREFLIES_WEBHOOK_SECRET: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  /** Sent as the `anthropic-workspace-id` header on every Anthropic request (needed for org-scoped keys). */
  ANTHROPIC_WORKSPACE_ID: z.string().optional(),
  /** Fallback Anthropic key (used when the primary runs out of credit) and its workspace id. */
  ANTHROPIC_API_KEY_2: z.string().optional(),
  ANTHROPIC_WORKSPACE_ID_2: z.string().optional(),
  /** Gemini (Google): the fact check, when enrichment.research.factCheck.provider is gemini. */
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default("gemini-4-hydrogen"),
  LLM_MODEL: z.string().default("claude-sonnet-5-5"),
  /** Model for the per-lead research task (web search). Defaults to LLM_MODEL. */
  RESEARCH_LLM_MODEL: z.string().optional(),
  /** Model for the Tier A fact check (default claude-sonnet-5-5). */
  VERIFY_LLM_MODEL: z.string().optional(),
  // Alerts
  ALERT_WEBHOOK_URL: z.string().optional(),
  // Dialer (brief §5): call logs arrive at POST /webhooks/dialer with header x-dialer-secret.
  DIALER_WEBHOOK_SECRET: z.string().optional(),
  /** Click-to-call URL template for the chosen dialer, e.g. https://dialer.example/call?to={phone}&agent={rep}. Unset: tel: link. */
  DIALER_CLICK_TO_CALL_URL: z.string().optional(),
  /** Console address for links in rep notifications. */
  CONSOLE_BASE_URL: z.string().default("https://leads.usaindiacfo.us"),
}).superRefine((e, ctx) => {
  if (e.NODE_ENV === "production" && !e.SERVICE_SHARED_SECRET) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["SERVICE_SHARED_SECRET"], message: "SERVICE_SHARED_SECRET is required in production" });
  }
  if (e.NODE_ENV === "production" && !e.ALLOWED_EMAIL_DOMAINS?.trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ALLOWED_EMAIL_DOMAINS"], message: "ALLOWED_EMAIL_DOMAINS is required in production" });
  }
  // Fail closed: a publicly known session secret or dev-login must never reach a deployed service.
  const deployed = e.NODE_ENV === "production" || !isLocalUrl(e.PUBLIC_BASE_URL);
  if (deployed && e.SESSION_SECRET === DEFAULT_SESSION_SECRET) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["SESSION_SECRET"], message: "SESSION_SECRET must be set (the default is public) when NODE_ENV=production or PUBLIC_BASE_URL is not localhost" });
  }
  if (deployed && e.ENABLE_DEV_LOGIN) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ENABLE_DEV_LOGIN"], message: "ENABLE_DEV_LOGIN is not allowed when NODE_ENV=production or PUBLIC_BASE_URL is not localhost" });
  }
  // Two names for one safety switch: if both are set they must agree. Guessing which one was meant could switch writing on.
  if (e.CRM_READ_ONLY !== undefined && e.ZOHO_READ_ONLY !== undefined && e.CRM_READ_ONLY !== e.ZOHO_READ_ONLY) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["CRM_READ_ONLY"], message: "CRM_READ_ONLY and ZOHO_READ_ONLY are both set and disagree; set only CRM_READ_ONLY" });
  }
}).transform((e) => {
  // Read-only unless a switch says "false". Both names carry the same value from here on.
  const readOnly = (e.CRM_READ_ONLY ?? e.ZOHO_READ_ONLY ?? "true") === "true";
  return { ...e, CRM_READ_ONLY: readOnly, ZOHO_READ_ONLY: readOnly };
});
export type EnvConfig = z.infer<typeof EnvConfig>;
