/** Config schema. All business rules (§19 decisions) live in config/*.yaml, validated here. */
import { z } from "zod";

const Rule = z.object({
  field: z.string(), // dotted path into EnrichedLeadInput / Lead, e.g. "company.employeeCount"
  op: z.enum(["exists", "eq", "neq", "in", "nin", "gte", "lte", "contains_any", "matches"]),
  value: z.unknown().optional(),
});

export const IcpConfig = z.object({
  version: z.string(),
  hardGates: z.array(Rule.extend({ name: z.string(), failReason: z.string() })),
  signals: z.array(Rule.extend({ name: z.string(), weight: z.number() })),
  qualifyThreshold: z.number().min(0).max(100),
  priority: z.object({ P1: z.number(), P2: z.number() }), // score >= P1 -> P1, >= P2 -> P2, else P3
  requiredFields: z.array(z.string()),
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
  apollo: z.object({
    revealPersonalEmails: z.boolean().default(false),
    revealPhone: z.boolean().default(false),
    /** Legacy People Search pull (apolloPoll job). Off by default. */
    searchPullEnabled: z.boolean().default(false),
  }).default({}),
  clay: z.object({ enabled: z.boolean().default(true) }).default({}),
});
export type EnrichmentConfig = z.infer<typeof EnrichmentConfig>;

export const AppConfig = z.object({
  icp: IcpConfig,
  routing: RoutingConfig,
  sla: SlaConfig,
  policy: PolicyConfig,
  zoho: ZohoMapping,
  playbook: PlaybookConfig,
  users: UsersConfig.default({}),
  enrichment: EnrichmentConfig.default({}),
});
export type AppConfig = z.infer<typeof AppConfig>;

export const DEFAULT_SESSION_SECRET = "dev-only-session-secret-change-me";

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
  // Zoho
  // Read-only mode (default): Sales OS never writes to Zoho; all writes go to the local overlay store.
  ZOHO_READ_ONLY: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  ZOHO_ACCOUNTS_URL: z.string().default("https://accounts.zoho.com"),
  ZOHO_API_DOMAIN: z.string().default("https://www.zohoapis.com"),
  ZOHO_CLIENT_ID: z.string().optional(),
  ZOHO_CLIENT_SECRET: z.string().optional(),
  ZOHO_REFRESH_TOKEN: z.string().optional(),
  ZOHO_WEBHOOK_TOKEN: z.string().optional(),
  // Providers
  APOLLO_API_KEY: z.string().optional(),
  APOLLO_BASE_URL: z.string().default("https://api.apollo.io"),
  CLAY_WEBHOOK_SECRET: z.string().optional(),
  // Clay enrichment table: the webhook source URL rows are POSTed to, and its optional auth token.
  CLAY_TABLE_WEBHOOK_URL: z.string().optional(),
  CLAY_TABLE_WEBHOOK_TOKEN: z.string().optional(),
  FIREFLIES_API_KEY: z.string().optional(),
  FIREFLIES_API_URL: z.string().default("https://api.fireflies.ai/graphql"),
  FIREFLIES_WEBHOOK_SECRET: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().default("claude-sonnet-5-5"),
  // Alerts
  ALERT_WEBHOOK_URL: z.string().optional(),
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
});
export type EnvConfig = z.infer<typeof EnvConfig>;
