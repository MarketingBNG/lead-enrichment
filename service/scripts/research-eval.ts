/**
 * Accuracy test set: researches N real Zoho leads (read-only) that pass the free Tier-0 check, runs the same research +
 * free Apollo people search as the pipeline, and writes a CSV for a human to mark right/wrong. Nothing is stored or revealed.
 *   CONFIG_DIR=../config node --env-file=../.env --import tsx scripts/research-eval.ts --n 20 --out ../research-eval.csv
 */
import { writeFileSync } from "node:fs";
import { loadAppConfig, loadEnv } from "../src/config/load.js";
import { createAnthropicLlm } from "../src/adapters/llm/index.js";
import { createApollo } from "../src/adapters/apollo/index.js";
import { createZohoCrm } from "../src/adapters/zoho/index.js";
import { buildResearchPrompt } from "../src/adapters/llm/prompts.js";
import { ResearchLlmOutput } from "../src/schemas/research.js";
import { mergeDecisionMakers } from "../src/research/contacts.js";
import { applyTwoSourceRule } from "../src/research/verify.js";
import { decideGate, triage } from "../src/core/gate.js";
import type { LlmUsage, Logger } from "../src/ports/index.js";
import type { Lead } from "../src/schemas/canonical.js";
import { systemClock } from "../src/util/clock.js";

const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1]! : d; };
const log: Logger = { info: () => {}, warn: () => {}, error: (o, m) => console.error("error:", m ?? "", JSON.stringify(o)) };
const csv = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""').replace(/\r?\n/g, " ")}"`;

async function main(): Promise<void> {
  const env = loadEnv();
  const config = loadAppConfig(env.CONFIG_DIR);
  const r = config.enrichment.research;
  const n = Number(arg("n", "20"));
  const out = arg("out", "../research-eval.csv");
  const model = env.RESEARCH_LLM_MODEL ?? env.LLM_MODEL;
  const crm = createZohoCrm({ env, mapping: config.zoho, policy: config.policy, sla: config.sla, clock: systemClock, log, fetch: globalThis.fetch });
  const llm = createAnthropicLlm({ apiKey: env.ANTHROPIC_API_KEY!, model, log });
  const apollo = createApollo({ apiKey: env.APOLLO_API_KEY!, baseUrl: env.APOLLO_BASE_URL, fetch: globalThis.fetch, clock: systemClock, query: {} });

  // Spread across ages: some recent, some older (skip leads the free check would hold anyway).
  const picked: Lead[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 6 && picked.length < n; page++) {
    const res = await crm.listLeads({ excludeStatuses: config.enrichment.excludedStatuses, excludeConverted: true, order: "created_desc", limit: 200, ...(cursor ? { cursor } : {}) });
    const ok = res.items.filter((l) => triage(l, config).holdReasons.length === 0);
    for (let i = 0; i < ok.length && picked.length < n; i += Math.max(1, Math.floor(ok.length / 4))) picked.push(ok[i]!);
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }
  console.log(`researching ${picked.length} leads with ${model}...`);

  const rows: string[] = [];
  let usd = 0;
  const queue = [...picked];
  const worker = async () => {
    for (let lead = queue.shift(); lead; lead = queue.shift()) {
      const tier0 = triage(lead, config);
      const pocName = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
      const p = buildResearchPrompt({
        company: { name: lead.company, ...(tier0.companyDomain ? { domain: tier0.companyDomain } : {}), ...(lead.country ? { country: lead.country } : {}) },
        poc: { name: pocName, ...(lead.title ? { title: lead.title } : {}), ...(lead.linkedinUrl ? { linkedinUrl: lead.linkedinUrl } : {}) },
        industryOptions: r.industryOptions, maxSearches: r.maxWebSearches,
      });
      let usage: LlmUsage | undefined;
      try {
        const [raw, hits] = await Promise.all([
          llm.structured({ task: "lead_research", system: p.system, prompt: p.prompt, schema: ResearchLlmOutput, maxTokens: 8000,
            webSearch: { maxUses: r.maxWebSearches, toolType: r.webSearchTool, blockedDomains: r.blockedDomains }, onUsage: (u) => { usage = u; } }),
          tier0.companyDomain ? apollo.searchPeople!({ domain: tier0.companyDomain, seniorities: r.findDecisionMakers.apolloSeniorities, perPage: 10 }).catch(() => []) : Promise.resolve([]),
        ]);
        const o = applyTwoSourceRule(raw);
        const dms = mergeDecisionMakers(o.contacts, hits, pocName, config.icp.decisionMaker);
        const data = { ...o, decisionMakers: dms };
        const gate = decideGate({ lead, tier0, research: data, cfg: config, now: new Date() });
        if (usage) usd += (usage.inputTokens * 2 + usage.outputTokens * 10) / 1e6 + usage.webSearches * 0.01;
        rows.push([
          lead.id, lead.company, pocName, lead.title, lead.country, tier0.companyDomain,
          gate.outcome, gate.reasons.join("; "), gate.preScore,
          o.company.found, o.company.summary, o.company.employeeRange, o.company.usPresence, o.company.indiaPresence,
          o.poc.decisionMaker, o.poc.reasoning,
          dms.map((c) => `${c.name} (${c.title ?? "?"}, ${c.decisionMaker}, ${c.source})`).join("; "),
          `${o.financeTeam.hasFinanceHead}${o.financeTeam.financeHeadName ? ` - ${o.financeTeam.financeHeadName}` : ""}`,
          o.triggers.map((t) => `${t.type}: ${t.detail}`).join("; "),
          o.outreach.openingLine, o.sources.map((s) => s.url).join(" "), o.confidence,
          o.verification.registry.found === "yes" ? `${o.verification.registry.legalName ?? ""} (${o.verification.registry.jurisdiction ?? "?"}, ${o.verification.registry.status ?? "?"})` : o.verification.registry.found,
          o.check.verified.join(" "), o.check.downgraded.join(" "),
          "", "", "", "", "", "",
        ].map(csv).join(","));
        console.log(`  ok  ${lead.company} -> ${gate.outcome} (${o.poc.decisionMaker}, ${dms.length} DMs, ${o.triggers.length} triggers)`);
      } catch (e) {
        console.log(`  ERR ${lead.company}: ${String(e).slice(0, 120)}`);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const header = ["Zoho ID", "Company", "POC", "Zoho title", "Country", "Domain", "Gate", "Hold reasons", "Fit",
    "Company found", "Summary", "Employees", "US presence", "India presence", "POC decision maker", "POC reasoning",
    "Decision makers found", "Finance head", "Triggers", "Opening line", "Sources", "Confidence", "Registry", "Verified (2 sources)", "Downgraded (1 source)",
    "CHECK: company facts right? (Y/N)", "CHECK: POC verdict right? (Y/N)", "CHECK: decision makers right? (Y/N/partly)",
    "CHECK: finance head right? (Y/N/?)", "CHECK: triggers real? (Y/N/none)", "CHECK: notes"].map(csv).join(",");
  writeFileSync(out, "﻿" + [header, ...rows].join("\r\n"), "utf8");
  console.log(`\nwrote ${rows.length} rows to ${out}  (~$${usd.toFixed(2)})`);
}
main().catch((e) => { console.error(e); process.exit(1); });
