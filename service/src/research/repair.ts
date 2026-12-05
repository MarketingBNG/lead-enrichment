/**
 * Structural repair of a research answer that failed validation. The AI sometimes sends every fact but in the wrong
 * shape (the whole answer nested in "company", a section as JSON text, details left inside company...). Re-asking costs
 * money live and is not possible in a batch, so the shape is fixed here instead.
 *
 * Structure only: values are moved, parsed, cut to the schema's limits or mapped to the bucket that holds them.
 * Nothing is invented and a missing section is never filled in. Returns null unless the result is schema-valid.
 */
import { ResearchLlmOutput, type ResearchLlmData } from "../schemas/research.js";
import { trimTooBig, unquoteStrings } from "../adapters/llm/anthropic.js";

type Obj = Record<string, unknown>;
const TOP = Object.keys(ResearchLlmOutput.shape);
const COMPANY = Object.keys(ResearchLlmOutput.shape.company.shape);
const DETAILS = Object.keys(ResearchLlmOutput.shape.details.unwrap().unwrap().shape);
const BUCKETS: Array<[number, number, string]> = [[1, 10, "1-10"], [11, 50, "11-50"], [51, 200, "51-200"], [201, 500, "201-500"], [501, 1000, "501-1000"], [1001, 5000, "1001-5000"], [5001, Infinity, "5000+"]];
/** A personal profile on linkedin.com itself (not a company page, not another site with the text in its address). */
const PROFILE = /^\s*(?:https?:\/\/)?(?:[\w-]+\.)*linkedin\.com\/in\/[^\s\/?#]/i;

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
/** Keys written with stray spaces ("employee Range"). */
const fixKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(fixKeys) : isObj(v)
  // A correctly written key wins over the same key written with spaces.
  ? Object.fromEntries(Object.entries(v).map(([k, x]): [string, unknown] => [k.replace(/\s+/g, ""), fixKeys(x)]).filter(([k], i, all) => Object.hasOwn(v, k) ? Object.keys(v)[i] === k : all.findIndex((e) => e[0] === k) === i))
  : v;
const clean = (v: unknown) => fixKeys(unquoteStrings(v));

export function repairResearchOutput(raw: unknown): { output: ResearchLlmData; notes: string[] } | null {
  try { return repair(raw); } catch { return null; }
}

function repair(raw: unknown): { output: ResearchLlmData; notes: string[] } | null {
  const first = clean(raw);
  if (!isObj(first)) return null;
  let o: Obj = first;
  const notes: string[] = [];
  /** The details section to lift fields into; null when the answer has something else there (left for validation to reject). */
  const details = (): Obj | null => isObj(o.details) ? o.details : o.details == null ? (o.details = {}) : null;

  // 1. A section sent as JSON text that runs on into its sibling sections ('{...}, "sources": [...]}'): read it as part of the whole answer.
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (typeof v !== "string" || !/^\s*[{[]/.test(v)) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(`{${JSON.stringify(k)}:${v}`); } catch { try { parsed = JSON.parse(`{${JSON.stringify(k)}:${v}}`); } catch { continue; } }
    const p = clean(parsed);
    if (!isObj(p)) continue;
    o[k] = p[k];
    for (const [k2, v2] of Object.entries(p)) if (k2 !== k && o[k2] === undefined) o[k2] = v2;
    notes.push(`${k}: JSON text read`);
  }

  // 2. The whole answer (or the company) wrapped in "company": lift the sections out.
  for (let i = 0; i < 3 && isObj(o.company) && isObj(o.company.company); i++) {
    const wrap = o.company;
    const inner: Obj = { ...(wrap.company as Obj) };
    for (const [k, v] of Object.entries(wrap)) {
      if (k === "company") continue;
      if (TOP.includes(k)) { if (o[k] === undefined) o[k] = v; }
      else if (COMPANY.includes(k)) { if (inner[k] === undefined) inner[k] = v; }
      else if (DETAILS.includes(k)) { const d = details(); if (d && d[k] === undefined) d[k] = v; }
    }
    o.company = inner;
    notes.push("company: unwrapped");
  }

  if (isObj(o.company)) {
    const c = o.company;
    // 3. Details (the object, or single fields) left inside company.
    const lift = (from: Obj) => {
      for (const k of Object.keys(from)) {
        if (!DETAILS.includes(k) || COMPANY.includes(k)) continue;
        const d = details(); // only made when there is a field to put in it
        if (d && d[k] === undefined) { d[k] = from[k]; notes.push(`details.${k}: lifted out of company`); }
      }
    };
    if (isObj(c.details)) lift(c.details);
    lift(c);
    // 4. A size written as another range ("10-50"): the bucket that holds its middle.
    const er = c.employeeRange;
    if (typeof er === "string" && !BUCKETS.some((b) => b[2] === er) && er !== "unknown") {
      const m = /^(\d[\d,]*)\s*(?:-|–|to)\s*(\d[\d,]*)$/i.exec(er.trim());
      if (m) {
        const mid = (Number(m[1]!.replace(/,/g, "")) + Number(m[2]!.replace(/,/g, ""))) / 2;
        const b = BUCKETS.find((x) => mid >= x[0] && mid <= x[1]);
        if (b) { c.employeeRange = b[2]; notes.push(`employeeRange ${er} -> ${b[2]}`); }
      }
    }
  }

  // 5. The contact's LinkedIn sent beside poc; "found" follows from whether a profile link was given (the prompt's own rule).
  if (isObj(o.poc)) {
    const beside = o.poc_linkedin;
    if (o.poc.linkedinUrl == null && o.poc.linkedinFound !== false && typeof beside === "string" && PROFILE.test(beside)) { o.poc.linkedinUrl = beside.trim(); notes.push("poc.linkedinUrl from poc_linkedin"); }
    if (o.poc.linkedinFound === undefined) { o.poc.linkedinFound = typeof o.poc.linkedinUrl === "string" && PROFILE.test(o.poc.linkedinUrl); notes.push("poc.linkedinFound from linkedinUrl"); }
  }

  // 6. Too long: cut to the schema's limits (live research does the same).
  let p = ResearchLlmOutput.safeParse(o);
  for (let i = 0; i < 3 && !p.success && p.error.issues.some((x) => x.code === "too_big"); i++) {
    o = trimTooBig(o, p.error.issues as never) as Obj;
    p = ResearchLlmOutput.safeParse(o);
    if (i === 0) notes.push("trimmed to the limits");
  }
  return p.success ? { output: p.data, notes } : null;
}
