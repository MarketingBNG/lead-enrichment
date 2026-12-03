import { describe, expect, it } from "vitest";
import { evalRule } from "../../src/core/rules.js";
import { normalizeDialNumber } from "../../src/core/allocation.js";
import { normalizeDomain } from "../../src/core/normalize.js";
import { sourceOf } from "../../src/core/lead-form.js";
import { isJunkCompany, isJunkLead } from "../../src/core/gate.js";
import { loadAppConfig } from "../../src/config/load.js";
import { fileURLToPath } from "node:url";

describe("round 6 core fixes", () => {
  it("'International' / 'Internal' titles are not job seekers; interns and students are", () => {
    const rule = loadAppConfig(fileURLToPath(new URL("../../../config", import.meta.url))).icp.hardGates.find((h) => h.name === "not_job_seeker")!;
    const ok = (title: string) => evalRule(rule, { person: { title } });
    expect(ok("Director - International Business")).toBe(true);
    expect(ok("Internal Auditor")).toBe(true);
    expect(ok("Finance Intern")).toBe(false);
    expect(ok("MBA Student")).toBe(false);
  });
  it("phone labels do not block the dialer", () => {
    expect(normalizeDialNumber("Mob: 98765 43210")).toBe("9876543210");
    expect(normalizeDialNumber("9876543210 (WhatsApp)")).toBe("9876543210");
    expect(normalizeDialNumber("N/A 12")).toBe("");
  });
  it("domain is trimmed after the path split; 'Preferred' is not a referral", () => {
    expect(normalizeDomain("www.abc.com / www.def.com")).toBe("abc.com");
    expect(sourceOf("Preferred Vendor").source).not.toBe("referral");
    expect(sourceOf("Referred by AA").source).toBe("referral");
  });
  it("a company name typed as the person's name is junk only when it is not the lead's own company", () => {
    expect(isJunkLead({ lastName: "Meena Infotech", company: "Meena Infotech", email: "info@meenainfotech.com" })).toBe(false);
    expect(isJunkLead({ lastName: "RS FINANCE SERVICES INDIA", company: "RS Finance Services" })).toBe(false);
    expect(isJunkLead({ lastName: "Sharma Traders", company: "" })).toBe(true);
    expect(isJunkCompany({ lastName: "Meena Infotech", company: "Meena Infotech" })).toBe(false);
    expect(isJunkCompany({ firstName: "Ravi", lastName: "Rao", company: "Ravi Rao" })).toBe(true);
  });
});
