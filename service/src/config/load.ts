import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { setStatusGroups } from "../core/status-groups.js";
import { AppConfig, EnvConfig, type CrmProvider } from "./schema.js";

function readYaml(dir: string, file: string): unknown {
  return parse(readFileSync(join(dir, file), "utf8"));
}

/**
 * The mapping file of each CRM (its field names, status words and stage names) and the config key it is loaded under.
 * Only the connected CRM's file is read. Shared rules still read Zoho's status words from config.zoho, so that key stays
 * required until those rules ask for neutral status groups instead.
 */
const CRM_MAPPING: Record<CrmProvider, { key: "zoho"; file: string }> = {
  zoho: { key: "zoho", file: "zoho-mapping.yaml" },
};

/** Loads and validates config/*.yaml for the connected CRM. Throws with a readable message on invalid config. */
export function loadAppConfig(configDir: string, provider: CrmProvider = "zoho"): AppConfig {
  const dir = resolve(configDir);
  const mapping = CRM_MAPPING[provider];
  const raw = {
    icp: readYaml(dir, "icp-rules.yaml"),
    routing: readYaml(dir, "routing.yaml"),
    sla: readYaml(dir, "sla.yaml"),
    policy: readYaml(dir, "policy.yaml"),
    [mapping.key]: readYaml(dir, mapping.file),
    playbook: readYaml(dir, "playbook.yaml"),
    enrichment: existsSync(join(dir, "enrichment.yaml")) ? (readYaml(dir, "enrichment.yaml") ?? {}) : {},
    users: readYaml(dir, "users.yaml"),
  };
  const parsed = AppConfig.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid config in ${dir}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  if (parsed.data.policy.autoSendEnabled) {
    // §11 safety rail: loud warning, never silent.
    console.warn("[sales-os] WARNING: policy.autoSendEnabled=true — outbound sends may bypass human approval.");
  }
  setStatusGroups(parsed.data.zoho.leadStatusGroups);
  return parsed.data;
}

export function loadEnv(env: NodeJS.ProcessEnv = process.env): EnvConfig {
  return EnvConfig.parse(env);
}
