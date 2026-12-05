/** The lead's local time and the "OK to call now" hint (console/src/localTime.ts): pure logic, tested here because the console has no test runner. */
import { describe, expect, it } from "vitest";
import { localTimeOf, zonesForPhone } from "../../../console/src/localTime.js";
import { parsePhone } from "../../../console/src/phone.js";

/** UTC offset in minutes of a zone at a moment. */
const FMT = new Map<string, Intl.DateTimeFormat>();
const offsetAt = (tz: string, t: number) => {
  let f = FMT.get(tz);
  if (!f) FMT.set(tz, f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }));
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return (Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour! % 24, +p.minute!) - t) / 60000;
};

describe("phone zone table", () => {
  // These were once merged with a zone that matched only in January and July (Algeria with Paris, Libya with Cairo, ...).
  it.each([
    ["+213 21 123456", "Africa/Algiers"], ["+212 522 123456", "Africa/Casablanca"], ["+211 912 345678", "Africa/Juba"],
    ["+218 21 1234567", "Africa/Tripoli"], ["+505 2222 3333", "America/Managua"], ["+30 21 0123 4567", "Europe/Athens"],
    ["+358 9 1234567", "Europe/Helsinki"], ["+20 2 12345678", "Africa/Cairo"], ["+44 20 7946 0958", "Europe/London"],
    // A country whose small second region has another clock shows its main time, not a range.
    ["+86 10 1234 5678", "Asia/Shanghai"], ["+380 44 123 4567", "Europe/Kyiv"], ["+56 2 2123 4567", "America/Santiago"],
  ])("%s shows the same clock as %s at every hour of 2026 and 2027", { timeout: 30_000 }, (phone, real) => {
    const zones = zonesForPhone(phone);
    expect(zones).toHaveLength(1);
    const wrong: string[] = [];
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2028, 0, 1) && wrong.length < 3; t += 3_600_000) {
      if (offsetAt(zones[0]!, t) !== offsetAt(real, t)) wrong.push(new Date(t).toISOString());
    }
    expect(wrong).toEqual([]);
  });
});

describe("zonesForPhone", () => {
  it("reads the zone from a country or area code", () => {
    expect(zonesForPhone("+1 212 555 0100")).toEqual(["America/New_York"]);
    expect(zonesForPhone("+1 (415) 555-0100")).toEqual(["America/Los_Angeles"]);
    expect(zonesForPhone("12125550100")).toEqual(["America/New_York"]); // country code typed without +
    expect(zonesForPhone("+91 98765 43210")).toEqual(["Asia/Kolkata"]);
    expect(zonesForPhone("919876543210")).toEqual(["Asia/Kolkata"]);
    expect(zonesForPhone("+91 098765 43210")).toEqual(["Asia/Kolkata"]);
    expect(zonesForPhone("0044 20 7946 0958")).toEqual(["Europe/London"]);
    expect(zonesForPhone("+971 50 123 4567")).toEqual(["Asia/Dubai"]);
    expect(zonesForPhone("+65 6123 4567")).toEqual(["Asia/Singapore"]);
  });

  it("gives every zone an area code covers", () => {
    expect(zonesForPhone("+1 208 555 0100").sort()).toEqual(["America/Denver", "America/Los_Angeles"]);
    expect(zonesForPhone("+1 602 555 0100")).toEqual(["America/Phoenix"]);
  });

  it("places a bare number only when the lead's country says where it is", () => {
    // 9175550100 is both a valid Indian mobile and a New York number: no guess.
    expect(zonesForPhone("9175550100")).toEqual([]);
    expect(zonesForPhone("9175550100", "India")).toEqual(["Asia/Kolkata"]);
    expect(zonesForPhone("9175550100", "United States")).toEqual(["America/New_York"]);
    expect(zonesForPhone("(917) 555-0100", "USA")).toEqual(["America/New_York"]);
    expect(zonesForPhone("09876543210", "IN")).toEqual(["Asia/Kolkata"]);
    expect(zonesForPhone("9876543210", "Germany")).toEqual([]);
  });

  it("knows nothing for junk, unknown codes and countries with many zones", () => {
    expect(zonesForPhone("")).toEqual([]);
    expect(zonesForPhone(null)).toEqual([]);
    expect(zonesForPhone("call me")).toEqual([]);
    expect(zonesForPhone("+1 555")).toEqual([]);
    expect(zonesForPhone("+1 111 555 0100")).toEqual([]); // not an area code
    expect(zonesForPhone("+7 912 345 67 89")).toEqual([]); // Russia: eleven zones
    expect(zonesForPhone("+61 412 345 678")).toEqual([]); // Australia: a mobile cannot be placed
  });

  it("uses the first number when a field holds two", () => {
    expect(parsePhone("+1 212 555 0100 / +91 98765 43210")?.digits).toBe("12125550100");
    expect(zonesForPhone("+1 212 555 0100 / +91 98765 43210")).toEqual(["America/New_York"]);
  });
});

describe("localTimeOf", () => {
  const at = (iso: string) => new Date(iso);

  it("says OK inside 9 am to 6 pm on a weekday, their time", () => {
    // Tuesday 8 Dec 2026, 15:00 UTC = 10:00 in New York (EST).
    expect(localTimeOf(["America/New_York"], at("2026-12-08T15:00:00Z"))).toEqual({ text: "Tue 10:00 am", ok: true, why: "", spans: false });
    // 04:00 UTC = 9:30 in India.
    expect(localTimeOf(["Asia/Kolkata"], at("2026-12-08T04:00:00Z"))).toMatchObject({ text: "Tue 9:30 am", ok: true });
  });

  it("says why not outside those hours", () => {
    expect(localTimeOf(["America/New_York"], at("2026-12-08T12:00:00Z"))).toMatchObject({ text: "Tue 7:00 am", ok: false, why: "before 9 am there" });
    expect(localTimeOf(["America/New_York"], at("2026-12-08T23:00:00Z"))).toMatchObject({ text: "Tue 6:00 pm", ok: false, why: "after 6 pm there" });
    expect(localTimeOf(["America/New_York"], at("2026-12-08T22:59:00Z"))).toMatchObject({ text: "Tue 5:59 pm", ok: true });
    // Saturday 12 Dec 2026, 16:00 UTC = 11:00 in New York.
    expect(localTimeOf(["America/New_York"], at("2026-12-12T16:00:00Z"))).toMatchObject({ text: "Sat 11:00 am", ok: false, why: "weekend there" });
    // Midnight and noon read as 12, never 0.
    expect(localTimeOf(["Asia/Kolkata"], at("2026-12-08T18:30:00Z"))).toMatchObject({ text: "Wed 12:00 am", ok: false });
    expect(localTimeOf(["Asia/Kolkata"], at("2026-12-08T06:30:00Z"))).toMatchObject({ text: "Tue 12:00 pm", ok: true });
  });

  it("follows daylight saving time", () => {
    // 7 July 2026, 13:30 UTC = 9:30 in New York (EDT); the same UTC time in December is 8:30 (EST).
    expect(localTimeOf(["America/New_York"], at("2026-07-07T13:30:00Z"))).toMatchObject({ text: "Tue 9:30 am", ok: true });
    expect(localTimeOf(["America/New_York"], at("2026-12-08T13:30:00Z"))).toMatchObject({ text: "Tue 8:30 am", ok: false });
  });

  it("shows the range when an area code spans zones, and is OK only if every zone is", () => {
    const zones = ["America/Denver", "America/Los_Angeles"];
    // 16:30 UTC = 8:30 Pacific, 9:30 Mountain: early for part of the area.
    expect(localTimeOf(zones, at("2026-12-08T16:30:00Z"))).toEqual({ text: "Tue 8:30 am to 9:30 am", ok: false, why: "before 9 am there", spans: true });
    expect(localTimeOf(zones, at("2026-12-08T18:00:00Z"))).toMatchObject({ text: "Tue 10:00 am to 11:00 am", ok: true, spans: true });
    // Across midnight both days are named.
    expect(localTimeOf(zones, at("2026-12-08T07:30:00Z"))).toMatchObject({ text: "Mon 11:30 pm to Tue 12:30 am", ok: false });
  });

  it("returns null when the zone is not known", () => {
    expect(localTimeOf([], at("2026-12-08T15:00:00Z"))).toBeNull();
    expect(localTimeOf(["Not/AZone"], at("2026-12-08T15:00:00Z"))).toBeNull();
  });
});
