import { describe, expect, it } from "vitest";
import { registryState } from "../../src/core/gate.js";

// Registry text of the 14 leads held as company_status_unclear on 9 Dec 2026, hand-checked.
describe("registryState: live held leads of 9 Dec 2026", () => {
  it.each([
    "Active per Tofler and Filesure; Zaubacorp company-map page shows 'Converted and Dissolved' - conflicting",
    "Active per thecompanycheck and Instafinancials; Vakilsearch lists inactive for e-filing",
    "Private company incorporated 08 May 2024; status 'active' not explicitly stated; one aggregator shows Inactive For E-Filing",
    "Active per Tracxn; e-filing listed as inactive per IndiaFilings",
    "Active per Tofler and one Zaubacorp page; another Zaubacorp page and thecompanycheck say inactive for e-filing (conflict)",
    "Listed as a proprietorship incorporated 13-Dec-2021; explicit active/struck-off status not stated",
    "Active (Indian subsidiary; the CRM-named UK entity is dissolved)",
  ])("not a closure: %s", (s) => expect(registryState(s)).toBe("active"));
  it.each([
    "Conflicting: thecompanycheck says struck off; Crunchbase and Tracxn show active",
    "Conflicting: Strike Off per ZaubaCorp; Active per Tracxn",
    "Strike Off per zaubacorp and planetexim (March 2026); Active per startupcaservices and indiafilings (older updates)",
  ])("still unclear: %s", (s) => expect(registryState(s)).toBe("unclear"));
  it.each(["Strike Off", "Strike Off (per Zaubacorp and Tofler listings)", "Strike Off per Tofler and IndiaFilings; Zaubacorp snippet shows no status", "Strike Off per one aggregator; another lists Inactive"])(
    "closed: %s", (s) => expect(registryState(s)).toBe("closed"));
});
