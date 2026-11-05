import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { AppConfig, EnvConfig } from "./schema.js";

function readYaml(dir: string, file: string): unknown {
  return parse(readFileSync(join(dir, file), "utf8"));
}

/** Loads and validates config/*.yaml. Throws with a readable message on invalid config. */
export function loadAppConfig(configDir: string): AppConfig {
  const dir = resolve(configDir);
  const raw = {
    icp: readYaml(dir, "icp-rules.yaml"),
    routing: readYaml(dir, "routing.yaml"),
    sla: readYaml(dir, "sla.yaml"),
    policy: readYaml(dir, "policy.yaml"),
    zoho: readYaml(dir, "zoho-mapping.yaml"),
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
  return parsed.data;
}

export function loadEnv(env: NodeJS.ProcessEnv = process.env): EnvConfig {
  return EnvConfig.parse(env);
}
