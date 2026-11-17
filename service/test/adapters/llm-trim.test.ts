import { describe, expect, it } from "vitest";
import { z } from "zod";
import { trimTooBig } from "../../src/adapters/llm/anthropic.js";

describe("trimTooBig", () => {
  it("cuts only the too-long text and lists so the output validates without a retry", () => {
    const S = z.object({ a: z.object({ note: z.string().max(5), tags: z.array(z.string()).max(2) }), keep: z.string() });
    const v = { a: { note: "much too long", tags: ["x", "y", "z"] }, keep: "untouched text" };
    const r = S.safeParse(v);
    expect(r.success).toBe(false);
    const fixed = S.parse(trimTooBig(v, r.success ? [] : (r.error.issues as never)));
    expect(fixed).toEqual({ a: { note: "much ", tags: ["x", "y"] }, keep: "untouched text" });
    expect(v.a.note).toBe("much too long"); // input not mutated
  });
});
