/**
 * Live check of research + decision-maker finding for one company (real Anthropic + Apollo People Search; search is free,
 * nothing is revealed, nothing is written anywhere).
 *   CONFIG_DIR=../config node --env-file=../.env --import tsx scripts/research-dm.ts --company "DemandProps" --domain demandprops.com --name "Dev P" --title "VP Growth" --country US
 */
import { loadAppConfig, loadEnv } from "../src/config/load.js";
import { createAnthropicLlm } from "../src/adapters/llm/index.js";
import { createApollo } from "../src/adapters/apollo/index.js";
import { buildResearchPrompt } from "../src/adapters/llm/prompts.js";
import { ResearchLlmOutput } from "../src/schemas/research.js";
import { mergeDecisionMakers } from "../src/research/contacts.js";
import type { LlmUsage, Logger } from "../src/ports/index.js";
import { systemClock } from "../src/util/clock.js";

const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const log: Logger = { info: () => {}, warn: (o, m) => console.warn("warn:", m ?? "", JSON.stringify(o)), error: (o, m) => console.error("error:", m ?? "", JSON.stringify(o)) };

async function main(): Promise<void> {
  const env = loadEnv();
  const config = loadAppConfig(env.CONFIG_DIR);
  const r = config.enrichment.research;
  const company = arg("company")!, domain = arg("domain"), name = arg("name") ?? "", title = arg("title"), country = arg("country");
  const model = env.RESEARCH_LLM_MODEL ?? env.LLM_MODEL;
  const llm = createAnthropicLlm({ apiKey: env.ANTHROPIC_API_KEY!, model, log });
  const apollo = createApollo({ apiKey: env.APOLLO_API_KEY!, baseUrl: env.APOLLO_BASE_URL, fetch: globalThis.fetch, clock: systemClock, query: {} });
  const p = buildResearchPrompt({
    company: { name: company, ...(domain ? { domain } : {}), ...(country ? { country } : {}) },
    poc: { name, ...(title ? { title } : {}) }, industryOptions: r.industryOptions, maxSearches: r.maxWebSearches,
  });
  let usage: LlmUsage | undefined;
  const t0 = Date.now();
  const [out, hits] = await Promise.all([
    llm.structured({ task: "lead_research", system: p.system, prompt: p.prompt, schema: ResearchLlmOutput, maxTokens: 8000,
      webSearch: { maxUses: r.maxWebSearches, toolType: r.webSearchTool, blockedDomains: r.blockedDomains }, onUsage: (u) => { usage = u; } }),
    domain ? apollo.searchPeople!({ domain, seniorities: r.findDecisionMakers.apolloSeniorities, perPage: r.findDecisionMakers.maxApolloResults }) : Promise.resolve([]),
  ]);
  const dms = mergeDecisionMakers(out.contacts, hits, name, config.icp.decisionMaker);
  console.log(`\n${company} (${model}, ${((Date.now() - t0) / 1000).toFixed(0)}s, ${usage?.webSearches} searches, ${usage?.inputTokens} in / ${usage?.outputTokens} out)`);
  console.log(`POC ${name} [${title}]: ${out.poc.decisionMaker} - ${out.poc.reasoning}`);
  console.log(`Company: ${out.company.summary}`);
  console.log(`Web contacts: ${out.contacts.length}, Apollo hits: ${hits.length}\nDecision makers:`);
  for (const c of dms) console.log(`  - ${c.name} | ${c.title ?? "?"} | ${c.decisionMaker} | via ${c.source}${c.apolloId ? " | revealable" : ""}${c.evidence ? ` | ${c.evidence}` : ""}`);
  console.log(`Finance head: ${out.financeTeam.hasFinanceHead}${out.financeTeam.financeHeadName ? ` (${out.financeTeam.financeHeadName})` : ""} - ${out.financeTeam.note}`);
  console.log("Triggers:"); for (const t of out.triggers) console.log(`  - ${t.type} ${t.date ?? ""}: ${t.detail}`);
  console.log(`Opening line: ${out.outreach.openingLine}`); for (const p of out.outreach.talkingPoints) console.log(`  * ${p}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
