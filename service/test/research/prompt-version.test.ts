import { describe, expect, it } from "vitest";
import { RESEARCH_PROMPT_VERSION } from "../../src/adapters/llm/prompts.js";

// Research older than RESEARCH_PROMPT_VERSION is found by comparing the two as text. A new version that sorts BEFORE an earlier
// one makes the app treat research on the earlier version as current (4 Dec 2026: "copied-sites" < "website-is-identity").
describe("research prompt version", () => {
  it("sorts after every earlier version", () => {
    for (const old of ["2026-11-17.2", "2026-11-24.us-proof-identity", "2026-12-04.website-is-identity"]) {
      expect(RESEARCH_PROMPT_VERSION > old, `${RESEARCH_PROMPT_VERSION} must sort after ${old}`).toBe(true);
    }
  });
});
