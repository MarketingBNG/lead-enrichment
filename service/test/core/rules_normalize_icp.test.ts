import { describe, expect, it } from "vitest";
import { evalRule, getPath } from "../../src/core/rules.js";
import { normalizeDomain, normalizeEnrichedLead, normalizeLinkedin, normalizeCountry, validateRequired } from "../../src/core/normalize.js";
import { scoreIcp } from "../../src/core/icp.js";
import { icp, input } from "./fixtures.js";

const obj = { a: { n: 5, s: "Hello", arr: ["US", "IN"], empty: "", none: null } };

describe("getPath", () => {
  it("reads nested and missing paths", () => {
    expect(getPath(obj, "a.n")).toBe(5);
    expect(getPath(obj, "a.x.y")).toBeUndefined();
    expect(getPath(null, "a")).toBeUndefined();
  });
});

describe("evalRule", () => {
  it("exists", () => {
    expect(evalRule({ field: "a.n", op: "exists" }, obj)).toBe(true);
    expect(evalRule({ field: "a.empty", op: "exists" }, obj)).toBe(false);
    expect(evalRule({ field: "a.none", op: "exists" }, obj)).toBe(false);
  });
  it("eq / neq", () => {
    expect(evalRule({ field: "a.n", op: "eq", value: 5 }, obj)).toBe(true);
    expect(evalRule({ field: "a.n", op: "eq", value: 6 }, obj)).toBe(false);
    expect(evalRule({ field: "a.n", op: "neq", value: 6 }, obj)).toBe(true);
    expect(evalRule({ field: "a.n", op: "neq", value: 5 }, obj)).toBe(false);
  });
  it("in / nin", () => {
    expect(evalRule({ field: "a.s", op: "in", value: ["Hello", "x"] }, obj)).toBe(true);
    expect(evalRule({ field: "a.s", op: "in", value: ["x"] }, obj)).toBe(false);
    expect(evalRule({ field: "a.s", op: "nin", value: ["x"] }, obj)).toBe(true);
    expect(evalRule({ field: "a.s", op: "nin", value: ["Hello"] }, obj)).toBe(false);
  });
  it("gte / lte", () => {
    expect(evalRule({ field: "a.n", op: "gte", value: 5 }, obj)).toBe(true);
    expect(evalRule({ field: "a.n", op: "gte", value: 6 }, obj)).toBe(false);
    expect(evalRule({ field: "a.n", op: "lte", value: 5 }, obj)).toBe(true);
    expect(evalRule({ field: "a.n", op: "lte", value: 4 }, obj)).toBe(false);
    expect(evalRule({ field: "a.s", op: "gte", value: 1 }, obj)).toBe(false);
  });
  it("contains_any is case-insensitive and treats scalars as arrays", () => {
    expect(evalRule({ field: "a.arr", op: "contains_any", value: ["us"] }, obj)).toBe(true);
    expect(evalRule({ field: "a.arr", op: "contains_any", value: ["UK"] }, obj)).toBe(false);
    expect(evalRule({ field: "a.s", op: "contains_any", value: ["HELLO"] }, obj)).toBe(true);
  });
  it("matches uses the i flag and survives a bad regex", () => {
    expect(evalRule({ field: "a.s", op: "matches", value: "^hel" }, obj)).toBe(true);
    expect(evalRule({ field: "a.s", op: "matches", value: "^bye" }, obj)).toBe(false);
    expect(evalRule({ field: "a.s", op: "matches", value: "(" }, obj)).toBe(false);
  });
  it("missing field is false except for neq and nin", () => {
    for (const op of ["exists", "eq", "in", "gte", "lte", "contains_any", "matches"] as const) {
      expect(evalRule({ field: "a.missing", op, value: op === "in" || op === "contains_any" ? ["x"] : op === "matches" ? "." : 1 }, obj)).toBe(false);
    }
    expect(evalRule({ field: "a.missing", op: "neq", value: 1 }, obj)).toBe(true);
    expect(evalRule({ field: "a.missing", op: "nin", value: [1] }, obj)).toBe(true);
  });
});

describe("normalize", () => {
  it("normalizeDomain", () => {
    expect(normalizeDomain("HTTPS://www.Acme.com/about?x=1")).toBe("acme.com");
    expect(normalizeDomain("acme.io:8080/x")).toBe("acme.io");
    expect(normalizeDomain("  ")).toBeUndefined();
  });
  it("normalizeLinkedin", () => {
    expect(normalizeLinkedin("http://in.linkedin.com/in/Asha-Rao/?trk=x")).toBe("https://www.linkedin.com/in/asha-rao");
    expect(normalizeLinkedin("linkedin.com/in/bob")).toBe("https://www.linkedin.com/in/bob");
  });
  it("normalizeCountry", () => {
    for (const c of ["US", "usa", "United States"]) expect(normalizeCountry(c)).toBe("US");
    for (const c of ["India", "IN", "in"]) expect(normalizeCountry(c)).toBe("IN");
    expect(normalizeCountry("Germany")).toBe("Germany");
  });
  it("normalizeEnrichedLead trims, lowercases, derives domain, normalizes countries", () => {
    const out = normalizeEnrichedLead(input({
      person: { firstName: "  Asha ", email: " Asha@Acme.COM ", linkedinUrl: "https://linkedin.com/in/AshaRao/" },
      company: { name: " Acme ", domain: undefined, country: "United States", countries: ["USA", "India", "US"] },
    }));
    expect(out.person.firstName).toBe("Asha");
    expect(out.person.email).toBe("asha@acme.com");
    expect(out.person.linkedinUrl).toBe("https://www.linkedin.com/in/asharao");
    expect(out.company.name).toBe("Acme");
    expect(out.company.domain).toBe("acme.com");
    expect(out.company.country).toBe("US");
    expect(out.company.countries).toEqual(["US", "IN"]);
  });
  it("does not derive a domain from a free email provider", () => {
    const out = normalizeEnrichedLead(input({ person: { email: "x@gmail.com" }, company: { domain: undefined } }));
    expect(out.company.domain).toBeUndefined();
  });
  it("validateRequired returns missing dotted paths", () => {
    expect(validateRequired(input({ company: { name: "" } }), ["person.lastName", "company.name", "company.domain", "person.phone"]))
      .toEqual(["company.name", "person.phone"]);
  });
});

describe("scoreIcp", () => {
  it("qualifies a strong lead as P1 and caps at 100", () => {
    const r = scoreIcp(input({ signals: { hiring: true } }), icp);
    expect(r.score).toBe(100);
    expect(r.priority).toBe("P1");
    expect(r.qualified).toBe(true);
    expect(r.failedGates).toEqual([]);
  });
  it("sums weights and sets priority", () => {
    const r = scoreIcp(input({ person: { title: "Engineer" }, company: { industry: "Retail" } }), icp);
    expect(r.matchedSignals).toEqual(["cross_border", "size", "not_too_large"]);
    expect(r.score).toBe(60);
    expect(r.priority).toBe("P2");
    expect(scoreIcp(input({ person: { title: "Engineer" }, company: { industry: "Retail", countries: [] } }), icp).priority).toBe("P3");
  });
  it("fails hard gates", () => {
    const r = scoreIcp(input({ person: { email: undefined, title: "Student" } }), icp);
    expect(r.qualified).toBe(false);
    expect(r.failedGates.map((g) => g.name)).toEqual(["contactable", "not_job_seeker"]);
  });
  it("below threshold is not qualified", () => {
    const r = scoreIcp(input({ person: { title: "Engineer" }, company: { industry: "Retail", countries: [], employeeCount: 5000 } }), icp);
    expect(r.score).toBe(20);
    expect(r.qualified).toBe(false);
  });
  it("missing required field blocks qualification", () => {
    const r = scoreIcp(input({ company: { name: "" } }), icp);
    expect(r.missingRequired).toEqual(["company.name"]);
    expect(r.qualified).toBe(false);
  });
});
