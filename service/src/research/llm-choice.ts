/**
 * Which AI does the fact check. enrichment.research.factCheck.provider = "gemini" uses Gemini (deps.gemini, set when
 * GEMINI_API_KEY is present); anything else, or Gemini chosen but no key, uses the app's own LLM (Claude). Falling back is
 * deliberate: a missing key must not stop fact checks (and so releases), it only changes who does them.
 */
import type { AppConfig } from "../config/schema.js";
import type { Deps } from "../deps.js";
import type { LlmPort } from "../ports/index.js";

export function factCheckLlm(deps: Pick<Deps, "llm" | "gemini">, cfg: AppConfig): LlmPort {
  return cfg.enrichment.research.factCheck.provider === "gemini" && deps.gemini ? deps.gemini : deps.llm;
}
