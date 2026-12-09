import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GATE_RULES_VERSION } from "../../src/core/gate.js";

// Held leads are re-checked automatically only when GATE_RULES_VERSION changes (9 Dec 2026: it stayed at 5 Dec through two rule
// changes, so nothing was re-checked). When gate.ts changes: bump GATE_RULES_VERSION, then paste the new hash shown below here.
const PINNED = { version: "2026-12-09.registry-wording", sha: "862a9ce44e7c6a5d" };

describe("gate rules version", () => {
  it("is bumped whenever gate.ts changes", () => {
    const src = readFileSync(fileURLToPath(new URL("../../src/core/gate.ts", import.meta.url)), "utf8").replace(/\r\n/g, "\n");
    const sha = createHash("sha256").update(src).digest("hex").slice(0, 16);
    if (sha !== PINNED.sha) expect(GATE_RULES_VERSION, `gate.ts changed (hash ${sha}): bump GATE_RULES_VERSION and pin the new hash`).not.toBe(PINNED.version);
    expect(sha, `pin { version: "${GATE_RULES_VERSION}", sha: "${sha}" }`).toBe(PINNED.sha);
  });
});
