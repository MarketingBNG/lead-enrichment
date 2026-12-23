/**
 * Zoho People, attendance only and read only (one GET per person). Own refresh token (ZOHO_PEOPLE_REFRESH_TOKEN, scope
 * ZohoPeople.attendance.READ, made by a People admin so it can read everyone). Docs: https://www.zoho.com/people/api/attendance-entries.html
 */
import type { AttendancePort, Clock } from "../../ports/index.js";
import { parseDayEntries } from "../../core/attendance.js";
import { createTokenProvider } from "./auth.js";

export interface PeopleOptions { baseUrl: string; accountsUrl: string; clientId: string; clientSecret: string; refreshToken: string; fetch: typeof fetch; clock: Clock; timeoutMs?: number }

/** Zoho People of the same region as the accounts host (accounts.zoho.in -> people.zoho.in). */
export const peopleBaseFor = (accountsUrl: string): string => `https://people.zoho.${/accounts\.zoho\.([a-z.]+)/i.exec(accountsUrl)?.[1] ?? "com"}`;

/** Field names of an answer that could not be read (never the values: this is HR data). */
export function shapeOf(v: unknown, depth = 0): string {
  if (Array.isArray(v)) return `[${v.length ? shapeOf(v[0], depth + 1) : ""}]`;
  if (v && typeof v === "object") return depth > 3 ? "{}" : `{${Object.entries(v).slice(0, 15).map(([k, x]) => `${/^\d/.test(k) ? "<date>" : k.slice(0, 30)}${x && typeof x === "object" ? `:${shapeOf(x, depth + 1)}` : ""}`).join(",")}}`;
  return typeof v;
}

export function createZohoPeople(o: PeopleOptions): AttendancePort {
  const tokens = createTokenProvider({ accountsUrl: o.accountsUrl, clientId: o.clientId, clientSecret: o.clientSecret, refreshToken: o.refreshToken, fetch: o.fetch, clock: o.clock });
  return {
    async day(email, istDate) {
      const [y, m, d] = istDate.split("-");
      const qs = new URLSearchParams({ date: `${d}-${m}-${y}`, dateFormat: "dd-MM-yyyy", emailId: email });
      const get = async () => o.fetch(`${o.baseUrl.replace(/\/$/, "")}/people/api/attendance/getAttendanceEntries?${qs}`, {
        method: "GET", headers: { authorization: `Zoho-oauthtoken ${await tokens.getToken()}` }, signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
      });
      let res = await get();
      if (res.status === 401) { tokens.invalidate(); res = await get(); }
      if (!res.ok) throw new Error(`zoho_people_http_${res.status}`);
      const body: unknown = await res.json().catch(() => null);
      const r = parseDayEntries(body);
      if (!r) throw new Error(`zoho_people_unreadable ${shapeOf(body).slice(0, 300)}`);
      return r;
    },
  };
}
