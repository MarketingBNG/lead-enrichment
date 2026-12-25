import { describe, expect, it } from "vitest";
import { cleanTitle, fillProblems, isPlaceholderCompany, namesConflict, titlesConflict, type FillContext } from "../../src/core/crm-fill-rules.js";

const FREE = ["gmail.com", "ymail.com"];
const ctx = (lead: object, data: object = {}, person?: object, enr: object = {}): FillContext => {
  const d = data as { company?: object; poc?: object; details?: object };
  return { lead: { id: "1", ...lead } as never, freeMailDomains: FREE,
    data: { company: { found: true, employeeRange: "11-50", website: null, ...d.company }, poc: { confirmedTitle: null, ...d.poc }, details: d.details } as never,
    enrichments: person ? [{ id: "e", zohoLeadId: "1", provider: "apollo", status: "done", data: { ...enr, raw: person } } as never] : [] };
};

describe("values that are not about this lead (real cases, 25 Dec 2026)", () => {
  it("a placeholder company: no size, no revenue", () => {
    for (const lead of [{ company: "Na", domain: "na.com" }, { company: "No", domain: "songs.example" }, { company: "Abc", domain: "Na.com" }, { company: "qwe", domain: "na.com" }])
      expect(fillProblems({ annualRevenue: 200_000_000, employeeCount: 300 }, ctx({ ...lead, email: "x@gmail.com" }, { details: { revenueBasis: "stated", revenueRange: "$200M" } })), lead.company).toMatchObject({ annualRevenue: { reason: "placeholder_company", contradicted: true }, employeeCount: { reason: "placeholder_company" } });
    expect(isPlaceholderCompany({ company: "NA", email: "a@bigfirm.example" } as never, FREE)).toBe(false);
    for (const company of ["Nano Tech", "ABC Process Solutions", "Nope Foods", "Testbook", "Abacus", "Company Bakery"]) expect(isPlaceholderCompany({ company, email: "a@gmail.com" } as never, FREE), company).toBe(false);
  });
  it("the contact's job at another company", () => {
    const p = fillProblems({ title: "Enterprise Services Manager", employeeCount: 102_000, linkedinUrl: "https://www.linkedin.com/in/nikhil-verma-000111/" },
      ctx({ firstName: "Nikhil", lastName: "Verma", company: "Happy Paws Club" }, { company: { employeeRange: "unknown", website: "https://happypaws.example" }, poc: { confirmedTitle: "Founder, Happy Paws" } },
        { first_name: "Nikhil", last_name: "Verma", organization: { name: "Big Telecom" } }, { title: "Enterprise Services Manager", employeeCount: 102_000, companyDomain: "bigtelecom.example", linkedinUrl: "https://www.linkedin.com/in/nikhil-verma-000111/" }));
    expect(p).toMatchObject({ title: { reason: "other_company", contradicted: true }, employeeCount: { reason: "other_company", contradicted: true }, linkedinUrl: { reason: "other_company", contradicted: false } });
  });
  it("another person: title, LinkedIn and email go together", () => {
    const p = fillProblems({ linkedinUrl: "http://www.linkedin.com/in/rohan-baskar-1a2b3c", secondaryEmail: "rohanbaskar@example.com", employeeCount: 470 },
      ctx({ firstName: "Rohan Kumar", lastName: "Bhatia" }, { company: { employeeRange: "201-500", website: "https://ledgerfirm.example" } }, { first_name: "Rohan", last_name: "Baskar" }, { linkedinUrl: "http://www.linkedin.com/in/rohan-baskar-1a2b3c", personalEmail: "rohanbaskar@example.com", employeeCount: 470, companyDomain: "ledgerfirm.example" }));
    expect(p).toMatchObject({ linkedinUrl: { reason: "other_person", contradicted: true }, secondaryEmail: { reason: "other_person", contradicted: true } });
  });
  it("size: none without a researched size, none far from it; a good match has no problem", () => {
    expect(fillProblems({ employeeCount: 5900 }, ctx({ company: "Greenleaf", domain: "greenleaf.example" }, { company: { employeeRange: "unknown", website: "https://greenleaf.example" } }))).toEqual({ employeeCount: expect.objectContaining({ reason: "no_size", contradicted: false }) });
    expect(fillProblems({ employeeCount: 15 }, ctx({}, { company: { employeeRange: "51-200" } })).employeeCount).toMatchObject({ reason: "size_conflict", contradicted: true });
    expect(fillProblems({ employeeCount: 48 }, ctx({}, { company: { employeeRange: "51-200" } })).employeeCount).toMatchObject({ reason: "size_conflict", contradicted: false });
    expect(fillProblems({ employeeCount: 1400, title: "Managing Director", linkedinUrl: "http://www.linkedin.com/in/ayan-m" }, ctx({ lastName: "AK Mohapatra", company: "Tavara Technologies Ltd.", domain: "tavara.com" }, { company: { employeeRange: "1,001-5,000", website: "https://tavara.com" }, poc: { confirmedTitle: "Founder & Managing Director" } },
      { first_name: "Ayan", last_name: "Mohapatra", organization: { name: "TAVARA Technologies" } }, { employeeCount: 1400, title: "Managing Director", linkedinUrl: "http://www.linkedin.com/in/ayan-m", companyDomain: "tavara.in" }))).toEqual({});
  });
  it("revenue: estimates and doubted or misread figures", () => {
    const why = (revenueRange: string, n = 5_000_000) => fillProblems({ annualRevenue: n }, ctx({}, { details: { revenueBasis: "stated", revenueRange } })).annualRevenue?.reason;
    expect(why("$90M per Datanyze (third-party estimate; looks high)")).toBe("revenue_doubted"); expect(why("$200M (ZoomInfo)")).toBe("revenue_estimate"); expect(why("$295", 295)).toBe("revenue_misread");
    expect(why("USD 2M stated by company; margins look high for the sector")).toBeUndefined(); expect(why("$400M per RocketReach; looks high for the headcount")).toBe("revenue_doubted");
    expect(why("INR 1,930 Cr for FY2025, per audited accounts")).toBeUndefined();
  });
  it("found in review: a value is wrong only when no lookup of the right person or company gives it", () => {
    const e = (o: object, raw: object) => ({ id: "e", zohoLeadId: "1", provider: "apollo", status: "done", data: { ...o, raw } }) as never;
    const lead = { firstName: "Ravi", lastName: "Shah", company: "Acme Tools", domain: "acme.in" }, base = ctx(lead, { company: { employeeRange: "11-50" } });
    const other = e({ title: "Director", employeeCount: 30, companyDomain: "acme.in" }, { first_name: "Sunil", last_name: "Verma" }), right = e({ title: "Director", companyDomain: "acme.in" }, { first_name: "Ravi", last_name: "Shah" });
    expect(fillProblems({ title: "Director", employeeCount: 30 }, { ...base, enrichments: [other] })).toEqual({ title: expect.objectContaining({ reason: "other_person" }) }); // the size is still their company's
    for (const enrichments of [[other, right], [right, other]]) expect(fillProblems({ title: "Director", employeeCount: 30 }, { ...base, enrichments })).toEqual({});
    expect(fillProblems({ title: "Director" }, { ...ctx(lead, { poc: { confirmedTitle: "Director" } }), enrichments: [other] })).toEqual({});
  });
  it("found in review: the same company under another address or name form, a directory page, a business named after its owner", () => {
    const size = (lead: object, web: string | null, enr: object, org?: string) => fillProblems({ employeeCount: 30 }, ctx({ firstName: "A", lastName: "Shah", ...lead }, { company: { employeeRange: "11-50", website: web } }, { first_name: "A", last_name: "Shah", ...(org ? { organization: { name: org } } : {}) }, { employeeCount: 30, ...enr })).employeeCount;
    expect(size({ company: "SK Traders", domain: "sktraders.in" }, "https://sktraders.in", { companyDomain: "sktradersindia.com" }, "SK Traders")).toBeUndefined();
    expect(size({ company: "Shah Polymers" }, "https://www.indiamart.com/shah-polymers/", { companyDomain: "shahpolymers.in" })?.contradicted ?? false).toBe(false);
    expect(size({ company: "Green Grocers", domain: "greengrocers.in" }, "https://greengrocers.in", {}, "Big Bank")).toMatchObject({ reason: "other_company", contradicted: false });
    const rev = (lead: object, web: string) => fillProblems({ annualRevenue: 300_000 }, ctx(lead, { company: { website: web }, details: { revenueBasis: "stated", revenueRange: "USD 300K, audited" } })).annualRevenue;
    expect(rev({ firstName: "Rajesh", lastName: "Kumar", company: "Rajesh Kumar", email: "r@gmail.com" }, "https://rajeshkumarexports.com")).toBeUndefined();
    expect(rev({ firstName: "Rajesh", lastName: "Kumar", company: "Self employed", email: "r@gmail.com" }, "https://bigtelecom.example")).toMatchObject({ contradicted: true });
  });
  it("names", () => {
    for (const [a, b] of [["Rohan Kumar Bhatia", "Rohan Baskar"], ["Raj Patel", "Anil Mehta"], ["Imran Sheikh", "Vikram Rao"], ["Ramesh Gupta", "Rakesh Gupta"], ["Ramesh Gupta", "Rajesh Gupta"], ["Raj Kumar", "Dheeraj Kumar"], ["Ram Singh", "Vikram Singh"]] as const) expect(namesConflict(a, b), `${a} / ${b}`).toBe(true);
    for (const [a, b] of [["Meera", "Meera Sharma"], ["AK Mohapatra", "Ayan Mohapatra"], ["Ar. Varun Trivedi", "Varun Trivedi"], ["Anand Nambiar", "AnandNambiar"], ["Mohd. Irfan Khan", "Irfan Khan"], ["Venkat Raman", "Raman Venkat"], ["Suresh Mohapathra", "Suresh Mohapatra"], ["Dr Arjun Menon", "Arjun M"], ["Raj Kumar", "Raj Kumar Gupta"], ["Mike Johnson", "Michael Johnson"], ["Bill Carter", "William Carter"], ["Bob Lee", "Robert Lee"], ["Deepak Shah", "Dipak Shah"], ["Sameer Khan", "Samir Khan"], ["Laxmi Iyer", "Lakshmi Iyer"], ["Mohd Rizwan", "Mohammed Rizwan"], ["Ravi NA", "Ravi Shah"], ["Ravi Ravi", "Ravi Shah"], ["Ravi .", "Ravi Shah"], ["", "X Y"], ["राज कुमार", "Raj Kumar"]] as const) expect(namesConflict(a, b), `${a} / ${b}`).toBe(false);
  });
  it("titles", () => {
    for (const [a, b] of [["Enterprise Services Manager", "Founder, X; Founder, Y"], ["Articled Assistant", "Managing Partner"], ["President", "Vice President"], ["Founder", "Founder's Office Associate"], ["Founder", "Accounts Manager"]] as const) expect(titlesConflict(a, b), a).toBe(true);
    for (const [a, b] of [["CEO", "Co-Founder & CEO"], ["Executive Director", "Founder"], ["Director", "Managing Director"], ["C.E.O.", "Chief Executive Officer"], ["Manager", ""], ["", "Founder"], ["Owner", "Dentist"], ["Partner", "Chartered Accountant"], ["Founder", "Entrepreneur"], ["Chief Operating Officer", "Chief Operating Officer"]] as const) expect(titlesConflict(a, b), `${a} / ${b}`).toBe(false);
    expect(cleanTitle("Director (LinkedIn); Managing Director in one registry snapshot")).toBeUndefined();
  });
});
