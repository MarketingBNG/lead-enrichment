/**
 * Phase 1 Zoho CRM setup: creates the NEW fields, picklist values and the Conversations module
 * declared in zoho-setup/fields.json. SANDBOX FIRST.
 *
 *   npx tsx zoho-setup/apply.ts                      # dry run (default): prints the plan, no network
 *   npx tsx zoho-setup/apply.ts --apply --sandbox-confirmed
 *   ZOHO_SETUP_ALLOW_PROD=yes npx tsx zoho-setup/apply.ts --apply --production-confirmed
 *
 * Env: ZOHO_ACCOUNTS_URL, ZOHO_API_DOMAIN, ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN.
 * The refresh token needs ZohoCRM.settings.fields.ALL and ZohoCRM.settings.modules.ALL (setup only;
 * the running service uses a separate, narrower token, see docs/zoho-setup.md).
 *
 * Guarantees: GET before every create; existing fields/values are skipped; nothing is deleted or renamed.
 * Uses only global fetch, node built-ins and (optionally) the "yaml" package for a drift check.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type FieldSpec = {
  module: string; api_name: string; label: string; data_type: string;
  pick_list_values?: string[]; length?: number; unique?: boolean; lookup_module?: string; note?: string;
};
type SetupFile = {
  fields: FieldSpec[];
  picklistAdditions: { module: string; api_name: string; add: string[] }[];
  customModules: { api_name: string; singular_label: string; plural_label: string; fields: FieldSpec[] }[];
};
type ZohoField = { id: string; api_name: string; pick_list_values?: { id?: string; display_value: string; actual_value?: string }[] };

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const args = new Set(process.argv.slice(2));
const API_VERSION = "v8"; // VERIFY: current Zoho CRM REST version (v7/v8) for the org's data center

function log(s = ""): void { process.stdout.write(s + "\n"); }

function loadSetup(): SetupFile {
  return JSON.parse(readFileSync(join(here, "fields.json"), "utf8")) as SetupFile;
}

/** Cross-check fields.json against every "# NEW" line in config/zoho-mapping.yaml. Advisory only. */
function driftCheck(setup: SetupFile): string[] {
  let text: string;
  try { text = readFileSync(join(root, "config", "zoho-mapping.yaml"), "utf8"); } catch { return ["config/zoho-mapping.yaml not readable; drift check skipped"]; }
  try {
    const req = createRequire(join(root, "service", "package.json"));
    const yaml = req("yaml") as { parse: (s: string) => unknown };
    yaml.parse(text); // validates the file parses; comments (NEW markers) are read below
  } catch { /* yaml package not resolvable: fall back to fields.json only */ }
  const known = new Set([...setup.fields.map((f) => f.api_name), ...setup.customModules.map((m) => m.api_name)]);
  const warnings: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*[\w.]+:\s*([A-Za-z_][\w]*)\s*#\s*NEW\b(?!\s*value)/.exec(line);
    if (m && m[1] && !known.has(m[1])) warnings.push(`zoho-mapping.yaml marks ${m[1]} NEW but fields.json does not declare it`);
  }
  return warnings;
}

function printPlan(setup: SetupFile): void {
  log("Sales OS - Zoho Phase 1 setup plan (from zoho-setup/fields.json)");
  log("Nothing is deleted or renamed. Existing items are skipped after a GET.\n");
  const byModule = new Map<string, FieldSpec[]>();
  for (const f of setup.fields) byModule.set(f.module, [...(byModule.get(f.module) ?? []), f]);
  for (const [mod, fs] of byModule) {
    log(`[${mod}] create fields (${fs.length})`);
    for (const f of fs) log(`  + ${f.api_name.padEnd(26)} ${f.data_type.padEnd(20)} ${f.pick_list_values ? f.pick_list_values.join(" | ") : ""}`);
  }
  for (const p of setup.picklistAdditions) log(`[${p.module}] add picklist values to ${p.api_name}: ${p.add.join(" | ")}`);
  for (const m of setup.customModules) {
    log(`[custom module] ${m.api_name} (${m.singular_label}/${m.plural_label})`);
    for (const f of m.fields) log(`  + ${f.api_name.padEnd(26)} ${f.data_type}${f.lookup_module ? ` -> ${f.lookup_module}` : ""}`);
  }
  for (const w of driftCheck(setup)) log(`WARN ${w}`);
  log("\nManual UI steps (Blueprint, validation rule, conversion mapping, workflows, button): docs/zoho-setup.md");
}

class Zoho {
  private token = "";
  constructor(private readonly apiDomain: string, private readonly accountsUrl: string) {}

  async auth(): Promise<void> {
    const { ZOHO_CLIENT_ID: id, ZOHO_CLIENT_SECRET: secret, ZOHO_REFRESH_TOKEN: refresh } = process.env;
    if (!id || !secret || !refresh) throw new Error("ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET and ZOHO_REFRESH_TOKEN are required for --apply");
    const body = new URLSearchParams({ grant_type: "refresh_token", client_id: id, client_secret: secret, refresh_token: refresh });
    const res = await fetch(`${this.accountsUrl}/oauth/v2/token`, { method: "POST", body });
    const json = (await res.json()) as { access_token?: string; error?: string };
    if (!json.access_token) throw new Error(`Zoho token refresh failed: ${json.error ?? res.status}`);
    this.token = json.access_token;
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> {
    const res = await fetch(`${this.apiDomain}/crm/${API_VERSION}${path}`, {
      method,
      headers: { Authorization: `Zoho-oauthtoken ${this.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : {}) as T };
  }

  // VERIFY: GET /crm/{v}/settings/fields?module={module}
  async fields(module: string): Promise<ZohoField[] | null> {
    const r = await this.call<{ fields?: ZohoField[] }>("GET", `/settings/fields?module=${encodeURIComponent(module)}`);
    if (r.status === 204 || r.status === 400) return null; // module missing
    if (r.status >= 300) throw new Error(`GET fields ${module}: HTTP ${r.status} ${JSON.stringify(r.json)}`);
    return r.json.fields ?? [];
  }

  // VERIFY: GET /crm/{v}/settings/modules
  async moduleExists(apiName: string): Promise<boolean> {
    const r = await this.call<{ modules?: { api_name: string }[] }>("GET", "/settings/modules");
    if (r.status >= 300) throw new Error(`GET modules: HTTP ${r.status}`);
    return (r.json.modules ?? []).some((m) => m.api_name === apiName);
  }
}

/** Zoho field-create payload. VERIFY: body shape of POST /settings/fields?module= (data_type names, lookup, unique). */
function fieldPayload(f: FieldSpec): Record<string, unknown> {
  const p: Record<string, unknown> = { field_label: f.label, api_name: f.api_name, data_type: f.data_type };
  if (f.length) p.length = f.length;
  if (f.unique) p.unique = { casesensitive: false };
  if (f.pick_list_values) p.pick_list_values = f.pick_list_values.map((v) => ({ display_value: v, actual_value: v }));
  if (f.lookup_module) p.lookup = { module: { api_name: f.lookup_module } };
  return p;
}

async function apply(setup: SetupFile, zoho: Zoho): Promise<number> {
  let failures = 0;
  const report = (ok: boolean, msg: string) => { log(`${ok ? "OK  " : "FAIL"} ${msg}`); if (!ok) failures++; };

  // 1. Custom module first, so its fields can be created below.
  for (const m of setup.customModules) {
    if (await zoho.moduleExists(m.api_name)) { log(`SKIP module ${m.api_name} exists`); continue; }
    // VERIFY: POST /crm/{v}/settings/modules (custom module create; may require UI on some editions)
    const r = await zoho.call("POST", "/settings/modules", { modules: [{ api_name: m.api_name, singular_label: m.singular_label, plural_label: m.plural_label }] });
    report(r.status < 300, `create module ${m.api_name} (HTTP ${r.status}) ${r.status < 300 ? "" : JSON.stringify(r.json)}`);
  }

  // 2. Fields (GET first, skip existing).
  const all = [...setup.fields, ...setup.customModules.flatMap((m) => m.fields)];
  const cache = new Map<string, ZohoField[] | null>();
  const getFields = async (mod: string) => { if (!cache.has(mod)) cache.set(mod, await zoho.fields(mod)); return cache.get(mod)!; };
  for (const f of all) {
    const existing = await getFields(f.module);
    if (existing === null) { report(false, `${f.module}.${f.api_name}: module not found`); continue; }
    if (existing.some((e) => e.api_name === f.api_name)) { log(`SKIP ${f.module}.${f.api_name} exists`); continue; }
    const r = await zoho.call<{ fields?: { status: string; message?: string }[] }>("POST", `/settings/fields?module=${encodeURIComponent(f.module)}`, { fields: [fieldPayload(f)] });
    const ok = r.status < 300 && (r.json.fields?.[0]?.status ?? "success") === "success";
    report(ok, `create ${f.module}.${f.api_name} (HTTP ${r.status}) ${ok ? "" : JSON.stringify(r.json)}`);
  }

  // 3. Picklist additions: add only missing values; existing values are sent back untouched (never removed).
  for (const p of setup.picklistAdditions) {
    const fields = await getFields(p.module);
    const field = fields?.find((f) => f.api_name === p.api_name);
    if (!field) { report(false, `${p.module}.${p.api_name} not found`); continue; }
    const have = new Set((field.pick_list_values ?? []).map((v) => v.display_value));
    const missing = p.add.filter((v) => !have.has(v));
    if (missing.length === 0) { log(`SKIP ${p.module}.${p.api_name} already has all values`); continue; }
    // VERIFY: PATCH /crm/{v}/settings/fields/{id}?module= appends values; existing entries are passed by id.
    // Deals.Stage is a system picklist: if the API refuses, add the values in the UI (docs/zoho-setup.md step 4).
    const body = { fields: [{ id: field.id, pick_list_values: [
      ...(field.pick_list_values ?? []).filter((v) => v.id).map((v) => ({ id: v.id })),
      ...missing.map((v) => ({ display_value: v, actual_value: v })),
    ] }] };
    const r = await zoho.call("PATCH", `/settings/fields/${field.id}?module=${encodeURIComponent(p.module)}`, body);
    report(r.status < 300, `add to ${p.module}.${p.api_name}: ${missing.join(", ")} (HTTP ${r.status}) ${r.status < 300 ? "" : JSON.stringify(r.json)}`);
  }
  return failures;
}

/**
 * Sales OS is strictly read-only against the CRM. --apply is refused unless CRM_READ_ONLY (or its older name ZOHO_READ_ONLY)
 * is explicitly "false" (unset counts as read-only, matching the service default). Both set and disagreeing is refused too.
 */
export function assertWritesAllowed(env: Record<string, string | undefined>): void {
  const { CRM_READ_ONLY: crm, ZOHO_READ_ONLY: zoho } = env;
  if (crm !== undefined && zoho !== undefined && crm !== zoho) {
    throw new Error("CRM_READ_ONLY and ZOHO_READ_ONLY are both set and disagree; set only CRM_READ_ONLY. Refusing --apply.");
  }
  if ((crm ?? zoho) !== "false") {
    throw new Error("CRM_READ_ONLY is not \"false\": Sales OS must never create fields or modules in the CRM. Refusing --apply.");
  }
}

/**
 * Every check that must pass before --apply sends anything to the CRM: the read-only switch first, then the sandbox or
 * production confirmation. Throws (nothing is sent) when any fails.
 */
export function checkApplyAllowed(env: Record<string, string | undefined>, flags: Set<string>): { apiDomain: string; production: boolean } {
  assertWritesAllowed(env);
  const apiDomain = env.ZOHO_API_DOMAIN ?? "https://www.zohoapis.com";
  const isSandbox = /sandbox/i.test(apiDomain);
  if (flags.has("--sandbox-confirmed")) {
    if (!isSandbox) throw new Error(`--sandbox-confirmed but ZOHO_API_DOMAIN=${apiDomain} is not a sandbox domain (e.g. https://sandbox.zohoapis.com). Refusing.`);
    return { apiDomain, production: false };
  }
  if (flags.has("--production-confirmed")) {
    if (env.ZOHO_SETUP_ALLOW_PROD !== "yes") throw new Error("--production-confirmed also requires ZOHO_SETUP_ALLOW_PROD=yes. Refusing.");
    if (isSandbox) throw new Error("--production-confirmed but ZOHO_API_DOMAIN points at a sandbox. Refusing.");
    return { apiDomain, production: true };
  }
  throw new Error("--apply requires --sandbox-confirmed, or --production-confirmed with ZOHO_SETUP_ALLOW_PROD=yes");
}

async function main(): Promise<void> {
  const setup = loadSetup();
  printPlan(setup);
  if (!args.has("--apply")) { log("\nDRY RUN. Re-run with --apply --sandbox-confirmed to apply to the sandbox."); return; }

  const { apiDomain, production } = checkApplyAllowed(process.env, args);
  const accountsUrl = process.env.ZOHO_ACCOUNTS_URL ?? "https://accounts.zoho.com";
  if (production) log("\nPRODUCTION org. Only additive changes are made; no records are touched.");
  log(`\nApplying to ${apiDomain} ...`);
  const zoho = new Zoho(apiDomain, accountsUrl);
  await zoho.auth();
  const failures = await apply(setup, zoho);
  log(failures ? `\nDone with ${failures} failure(s). Fix and re-run; the script is idempotent.` : "\nDone. Now follow docs/zoho-setup.md for the manual steps.");
  if (failures) process.exitCode = 1;
}

if (process.argv[1] && /apply\.ts$/.test(process.argv[1])) {
  main().catch((e: unknown) => { process.stderr.write(`ERROR ${(e as Error).message}\n`); process.exitCode = 1; });
}
