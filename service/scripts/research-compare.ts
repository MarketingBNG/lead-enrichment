/**
 * Live smoke test + model trial for lead research (Claude + web search). Calls the real Anthropic API, never Zoho writes.
 *
 *   ANTHROPIC_API_KEY=... npx tsx scripts/research-compare.ts --company "Acme Inc" --domain acme.com --name "Asha Rao" --title CFO --country US
 *   ANTHROPIC_API_KEY=... ZOHO_...=... npx tsx scripts/research-compare.ts --lead 123456 --lead 789012
 *   ANTHROPIC_API_KEY=... ZOHO_...=... npx tsx scripts/research-compare.ts --sample 10
 *   --models claude-sonnet-5-5,claude-opus-5-5   (default)
 *
 * Bypasses the pipeline (no credits, no request keys), so it can be re-run freely. Prints one line per lead and model
 * plus totals, with an estimated cost.
 */
import { loadAppConfig, loadEnv } from "../src/config/load.js";
import { createAnthropicLlm } from "../src/adapters/llm/index.js";
import { buildResearchPrompt } from "../src/adapters/llm/prompts.js";
import { createZohoCrm } from "../src/adapters/zoho/index.js";
import { ResearchLlmOutput, type ResearchData } from "../src/schemas/research.js";
import { companyDomainOf, decideGate, triage } from "../src/core/gate.js";
import type { LlmUsage, Logger } from "../src/ports/index.js";
import type { Lead } from "../src/schemas/canonical.js";
import { systemClock } from "../src/util/clock.js";

// $ per million tokens (input, output); web search $10 per 1,000.
const PRICES: Record<string, [number, number]> = {
  "claude-sonnet-5-5": [2, 10], "claude-opus-5-5": [4, 20], "claude-haiku-5-5": [0.1, 0.5], "claude-fable-5-1": [10, 50],
};
const cost = (u: LlmUsage, model: string): number => {
  const [i, o] = PRICES[model] ?? [0, 0];
  return (u.inputTokens * i + u.outputTokens * o + u.cacheWriteTokens * i * 1.25 + u.cacheReadTokens * i * 0.1) / 1e6 + u.webSearches * 0.01;
};

function args(): Map<string, string[]> {
  const m = new Map<string, string[]>();
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (!a[i]!.startsWith("--")) continue;
    const k = a[i]!.slice(2);
    const v = a[i + 1] && !a[i + 1]!.startsWith("--") ? a[++i]! : "true";
    m.set(k, [...(m.get(k) ?? []), v]);
  }
  return m;
}

const log: Logger = { info: () => {}, warn: (o, m) => console.warn("warn:", m ?? "", JSON.stringify(o)), error: (o, m) => console.error("error:", m ?? "", JSON.stringify(o)) };

async function main(): Promise<void> {
  const env = loadEnv();
  const config = loadAppConfig(env.CONFIG_DIR);
  if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is required");
  const a = args();
  const models = (a.get("models")?.[0] ?? "claude-sonnet-5-5,claude-opus-5-5").split(",").map((s) => s.trim());

  const leads: Lead[] = [];
  const wantZoho = a.has("lead") || a.has("sample");
  if (wantZoho) {
    const crm = createZohoCrm({ env, mapping: config.zoho, policy: config.policy, sla: config.sla, clock: systemClock, log, fetch: globalThis.fetch });
    for (const id of a.get("lead") ?? []) { const l = await crm.getLead(id); if (l) leads.push(l); else console.warn(`lead ${id} not found`); }
    const n = Number(a.get("sample")?.[0] ?? 0);
    if (n > 0) {
      const r = await crm.listLeads({ excludeStatuses: config.enrichment.excludedStatuses, excludeConverted: true, order: "created_desc", limit: n });
      leads.push(...r.items);
    }
  } else {
    const name = (a.get("name")?.[0] ?? "Unknown Person").split(" ");
    leads.push({
      id: "manual", source: "manual", company: a.get("company")?.[0] ?? "", lastName: name.slice(1).join(" ") || name[0]!, firstName: name[0],
      title: a.get("title")?.[0], domain: a.get("domain")?.[0], email: a.get("email")?.[0], country: a.get("country")?.[0],
      linkedinUrl: a.get("linkedin")?.[0], status: null, salesOsManaged: false, converted: false, consent: { emailOptOut: false, whatsappConsent: false },
    });
  }
  if (leads.length === 0) throw new Error("no leads: pass --company/--title/... or --lead <zohoId> / --sample N");

  const r = config.enrichment.research;
  const totals = new Map<string, { usd: number; n: number; failed: number }>();
  for (const lead of leads) {
    const tier0 = triage(lead, config);
    const p = buildResearchPrompt({
      company: { name: lead.company, domain: companyDomainOf(lead, config.enrichment.gate.freeMailDomains), country: lead.country, industry: lead.industry, employeeCount: lead.employeeCount },
      poc: { name: [lead.firstName, lead.lastName].filter(Boolean).join(" "), title: lead.title, linkedinUrl: lead.linkedinUrl },
      industryOptions: r.industryOptions, maxSearches: r.maxWebSearches,
    });
    console.log(`\n=== ${lead.id} · ${lead.firstName ?? ""} ${lead.lastName} · ${lead.title ?? "(no title)"} · ${lead.company} · tier0: ${tier0.dm}${tier0.holdReasons.length ? " HOLD " + tier0.holdReasons.join(",") : ""}`);
    for (const model of models) {
      const llm = createAnthropicLlm({ apiKey: env.ANTHROPIC_API_KEY, model, log });
      let usage: LlmUsage | undefined;
      const t0 = Date.now();
      const tot = totals.get(model) ?? { usd: 0, n: 0, failed: 0 };
      totals.set(model, tot);
      try {
        const data: ResearchData = await llm.structured({
          task: "lead_research", system: p.system, prompt: p.prompt, schema: ResearchLlmOutput, maxTokens: 8000,
          webSearch: { maxUses: r.maxWebSearches, toolType: r.webSearchTool, blockedDomains: r.blockedDomains },
          onUsage: (u) => { usage = u; },
        });
        const gate = decideGate({ lead, tier0, research: data, cfg: config, now: new Date() });
        const usd = usage ? cost(usage, model) : 0;
        tot.usd += usd; tot.n++;
        console.log(`--- ${model} (${((Date.now() - t0) / 1000).toFixed(1)}s, $${usd.toFixed(3)}, searches ${usage?.webSearches ?? 0}, in ${usage?.inputTokens ?? 0} / out ${usage?.outputTokens ?? 0} tok, requests ${usage?.requests ?? 0})`);
        console.log(`    gate: ${gate.outcome.toUpperCase()} ${gate.reasons.join(", ")} · DM ${data.poc.decisionMaker} (${gate.dm}) · pre-score ${gate.preScore} ${gate.priority} · confidence ${data.confidence}`);
        console.log(`    company found=${data.company.found} · ${data.company.industry ?? "?"} · ${data.company.employeeRange} · HQ ${data.company.hqCountry ?? "?"} · US ${data.company.usPresence} / IN ${data.company.indiaPresence}`);
        console.log(`    ${data.company.summary}`);
        console.log(`    POC: ${data.poc.confirmedTitle ?? "-"} · ${data.poc.reasoning}`);
        for (const s of data.sources) console.log(`    · ${s.url} — ${s.note}`);
      } catch (e) {
        tot.failed++;
        console.log(`--- ${model} FAILED: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
      }
    }
  }
  console.log("\n=== totals");
  for (const [model, t] of totals) {
    const per = t.n ? t.usd / t.n : 0;
    console.log(`${model}: ${t.n} ok, ${t.failed} failed, $${t.usd.toFixed(3)} total, ~$${per.toFixed(3)}/lead, ~$${(per * r.monthlyCap).toFixed(0)} at monthlyCap ${r.monthlyCap}`);
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
