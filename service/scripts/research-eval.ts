/**
 * Accuracy test set: researches N real Zoho leads (read-only) that pass the free Tier-0 check, runs the same research +
 * free Apollo people search as the pipeline, and writes a CSV for a human to mark right/wrong. Nothing is stored or revealed.
 *   CONFIG_DIR=../config node --env-file=../.env --import tsx scripts/research-eval.ts --n 20 --out ../research-eval.csv
 * Same leads again (cost / quality comparison): --ids ../research-eval.csv (first column = Zoho ID) [--n 10]
 * Try another search tool without editing config: --tool web_search_20260209
 * Model comparison on the app's exact prompts: --prompts prompts.json (from POST /research/import {kind:"prompts", ids}) --model claude-opus-5-5
 *   [--no-factcheck] (research only). Uses the app's answer limit, repair step and fill-in.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { loadAppConfig, loadEnv } from "../src/config/load.js";
import { createAnthropicLlm } from "../src/adapters/llm/index.js";
import { createApollo } from "../src/adapters/apollo/index.js";
import { createZohoCrm } from "../src/adapters/zoho/index.js";
import { buildResearchPrompt } from "../src/adapters/llm/prompts.js";
import { ResearchLlmOutput } from "../src/schemas/research.js";
import { repairResearchOutput } from "../src/research/repair.js";
import { RESEARCH_FILL_PARTS } from "../src/adapters/llm/fill-in.js";
import { RESEARCH_MAX_TOKENS } from "../src/research/truncation.js";
import { mergeDecisionMakers } from "../src/research/contacts.js";
import { applyTwoSourceRule } from "../src/research/verify.js";
import { factCheck } from "../src/research/factcheck.js";
import type { ResearchData } from "../src/schemas/research.js";
import { decideGate, triage } from "../src/core/gate.js";
import type { LlmUsage, Logger } from "../src/ports/index.js";
import type { Lead } from "../src/schemas/canonical.js";
import { systemClock } from "../src/util/clock.js";

const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1]! : d; };
/** --deep: thorough-search instruction; --searches N: override the per-lead search limit (test runs only). */
const DEEP = process.argv.includes("--deep");
const SEARCHES = Number(arg("searches", "0")) || 0;
const NO_FC = process.argv.includes("--no-factcheck");
const notes: Record<string, number> = {};
const log: Logger = { info: (_o, m) => { if (m) notes[m] = (notes[m] ?? 0) + 1; }, warn: (o, m) => console.error("warn:", m ?? "", JSON.stringify(o).slice(0, 1500)), error: (o, m) => console.error("error:", m ?? "", JSON.stringify(o)) };
const csv = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""').replace(/\r?\n/g, " ")}"`;

async function main(): Promise<void> {
  const env = loadEnv();
  const config = loadAppConfig(env.CONFIG_DIR);
  const r = config.enrichment.research;
  const n = Number(arg("n", "20"));
  const out = arg("out", "../research-eval.csv");
  const model = arg("model", "") || (env.RESEARCH_LLM_MODEL ?? env.LLM_MODEL);
  const promptsFile = arg("prompts", "");
  const prompts: Record<string, { system: string; prompt: string }> = promptsFile
    ? Object.fromEntries((JSON.parse(readFileSync(promptsFile, "utf8")) as { leads: Array<{ id: string; system?: string; prompt?: string }> }).leads
      .filter((l) => l.system && l.prompt).map((l) => [l.id, { system: l.system!, prompt: l.prompt! }]))
    : {};
  const crm = createZohoCrm({ env, mapping: config.zoho, policy: config.policy, sla: config.sla, clock: systemClock, log, fetch: globalThis.fetch });
  const llm = createAnthropicLlm({ apiKey: env.ANTHROPIC_API_KEY!, model, log });
  const apollo = createApollo({ apiKey: env.APOLLO_API_KEY!, baseUrl: env.APOLLO_BASE_URL, fetch: globalThis.fetch, clock: systemClock, query: {} });

  const idsFile = arg("ids", "");
  const toolType = arg("tool", r.webSearchTool);
  // Spread across ages: some recent, some older (skip leads the free check would hold anyway).
  const picked: Lead[] = [];
  let cursor: string | undefined;
  if (promptsFile) {
    for (const id of Object.keys(prompts).slice(0, n)) { const l = await crm.getLead(id).catch(() => null); if (l) picked.push(l); }
  } else if (idsFile) {
    const ids = readFileSync(idsFile, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).slice(1)
      .map((l) => l.split(",")[0]!.replace(/"/g, "").trim()).filter(Boolean).slice(0, n);
    for (const id of ids) { const l = await crm.getLead(id).catch(() => null); if (l) picked.push(l); }
  }
  for (let page = 0; !idsFile && !promptsFile && page < 6 && picked.length < n; page++) {
    const res = await crm.listLeads({ excludeStatuses: config.enrichment.excludedStatuses, excludeConverted: true, order: "created_desc", limit: 200, ...(cursor ? { cursor } : {}) });
    const ok = res.items.filter((l) => triage(l, config).holdReasons.length === 0);
    for (let i = 0; i < ok.length && picked.length < n; i += Math.max(1, Math.floor(ok.length / 4))) picked.push(ok[i]!);
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }
  console.log(`researching ${picked.length} leads with ${model}, ${toolType}...`);
  // $ per million tokens (Sonnet 5.5: $2 in, $10 out; cache write 1.25x, cache read 0.1x) + $0.01 per search.
  const price = /haiku-5-5/.test(model) ? { in: 0.1, out: 0.5 } : /opus-5-5/.test(model) ? { in: 4, out: 20 } : { in: 2, out: 10 };
  const costOf = (u: LlmUsage) => (u.inputTokens * price.in + u.cacheWriteTokens * price.in * 1.25 + u.cacheReadTokens * price.in * 0.1 + u.outputTokens * price.out) / 1e6 + u.webSearches * 0.01;

  const rows: string[] = [];
  let usd = 0;
  const queue = [...picked];
  const worker = async () => {
    for (let lead = queue.shift(); lead; lead = queue.shift()) {
      const tier0 = triage(lead, config);
      const pocName = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
      const p = prompts[lead.id] ?? buildResearchPrompt({
        company: { name: lead.company, ...(tier0.companyDomain ? { domain: tier0.companyDomain } : {}), ...(lead.country ? { country: lead.country } : {}) },
        poc: { name: pocName, ...(lead.title ? { title: lead.title } : {}), ...(lead.linkedinUrl ? { linkedinUrl: lead.linkedinUrl } : {}) },
        industryOptions: r.industryOptions, maxSearches: r.maxWebSearches,
      });
      let usage: LlmUsage | undefined;
      try {
        const [raw, hits] = await Promise.all([
          llm.structured({ task: "lead_research", system: p.system + (DEEP ? "\nDEEP RESEARCH: an earlier quick pass could not confirm key facts. Search thoroughly: the contact's LinkedIn and other profiles, company team/about pages, registries, news, and the US-India link. Use every search you need." : ""),
            prompt: p.prompt, schema: ResearchLlmOutput, maxTokens: promptsFile ? RESEARCH_MAX_TOKENS : 8000,
            ...(promptsFile ? { repair: (i: unknown) => repairResearchOutput(i)?.output ?? null, fillIn: RESEARCH_FILL_PARTS } : {}),
            webSearch: { maxUses: SEARCHES || r.maxWebSearches, toolType, blockedDomains: r.blockedDomains }, onUsage: (u) => { usage = u; } }),
          tier0.companyDomain ? apollo.searchPeople!({ domain: tier0.companyDomain, seniorities: r.findDecisionMakers.apolloSeniorities, perPage: 10 }).catch(() => []) : Promise.resolve([]),
        ]);
        const o = applyTwoSourceRule(raw);
        const dms = mergeDecisionMakers(o.contacts, hits, pocName, config.icp.decisionMaker);
        let data: ResearchData = { ...o, decisionMakers: dms };
        let gate = decideGate({ lead, tier0, research: data, cfg: config, now: new Date() });
        let fcNote = "";
        let fcUsd = 0;
        if (gate.outcome === "pass" && r.factCheck.enabled && !NO_FC) {
          const fc = await factCheck(llm, config, data, { company: lead.company ?? "", ...(tier0.companyDomain ? { domain: tier0.companyDomain } : {}), pocName }, new Date());
          data = { ...fc.data, factCheck: fc.result };
          gate = decideGate({ lead, tier0, research: data, cfg: config, now: new Date() });
          if (fc.result.failed) gate = { ...gate, outcome: "hold", reasons: [...gate.reasons, "fact_check_failed"] };
          fcUsd = fc.result.usage ? costOf(fc.result.usage) : 0;
          fcNote = `${fc.result.confirmed} ok, ${fc.result.contradicted} wrong, ${fc.result.unverified} unverified ($${fcUsd.toFixed(3)})`
            + fc.result.claims.filter((c) => c.verdict === "contradicted").map((c) => ` | WRONG ${c.id}: ${c.note}`).join("");
        }
        const leadUsd = (usage ? costOf(usage) : 0) + fcUsd;
        usd += leadUsd;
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
          o.poc.linkedinUrl ?? "", Object.entries(o.details ?? {}).filter(([, v]) => Array.isArray(v) ? v.length : v).map(([k]) => k).join(" "),
          fcNote, leadUsd.toFixed(4), usage?.inputTokens, usage?.cacheWriteTokens, usage?.cacheReadTokens, usage?.outputTokens, usage?.webSearches,
          "", "", "", "", "", "",
        ].map(csv).join(","));
        console.log(`  ok  $${leadUsd.toFixed(3)} ${lead.company} -> ${gate.outcome} (${o.poc.decisionMaker}, ${dms.length} DMs, ${o.triggers.length} triggers, LI ${o.poc.linkedinUrl ? "yes" : "no"}, details ${Object.values(o.details ?? {}).filter((v) => Array.isArray(v) ? v.length : v).length}/13)${fcNote ? ` FACT CHECK: ${fcNote}` : ""}`);
      } catch (e) {
        console.log(`  ERR ${lead.company}: ${String(e).slice(0, 120)}`);
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const header = ["Zoho ID", "Company", "POC", "Zoho title", "Country", "Domain", "Gate", "Hold reasons", "Fit",
    "Company found", "Summary", "Employees", "US presence", "India presence", "POC decision maker", "POC reasoning",
    "Decision makers found", "Finance head", "Triggers", "Opening line", "Sources", "Confidence", "Registry", "Verified (2 sources)", "Downgraded (1 source)", "POC LinkedIn", "Details found", "Fact check", "Cost $", "Input tokens", "Cache write", "Cache read", "Output tokens", "Searches",
    "CHECK: company facts right? (Y/N)", "CHECK: POC verdict right? (Y/N)", "CHECK: decision makers right? (Y/N/partly)",
    "CHECK: finance head right? (Y/N/?)", "CHECK: triggers real? (Y/N/none)", "CHECK: notes"].map(csv).join(",");
  writeFileSync(out, "﻿" + [header, ...rows].join("\r\n"), "utf8");
  console.log(`\nwrote ${rows.length} rows to ${out}  (~$${usd.toFixed(2)})  ${JSON.stringify(notes)}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
