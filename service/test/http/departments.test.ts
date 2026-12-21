import { describe, expect, it } from "vitest";
import { addDepartment, deleteDepartment, departmentOf, emptyDepartments, parseDepartments, placePerson, renameDepartment } from "../../src/core/departments.js";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";

describe("departments rules", () => {
  it("add, rename, delete; names must be set, short and unique", () => {
    let d = addDepartment(emptyDepartments(), "d1", "  CFO   3 ");
    expect(d.departments[0]).toMatchObject({ id: "d1", name: "CFO 3", head: null });
    expect(d.version).toBe(1);
    expect(() => addDepartment(d, "d2", "cfo 3")).toThrow(/already/);
    expect(() => addDepartment(d, "d2", " ")).toThrow(/name/);
    expect(() => addDepartment(d, "d2", "x".repeat(61))).toThrow(/60/);
    d = renameDepartment(d, "d1", "CFO Three");
    expect(d.departments[0]!.name).toBe("CFO Three");
    expect(() => renameDepartment(d, "nope", "X")).toThrow(/no longer exists/);
    d = deleteDepartment(d, "d1");
    expect(d.departments).toHaveLength(0);
  });
  it("a person is in one place; a new head moves the old head to manager; null = no department", () => {
    let d = addDepartment(addDepartment(emptyDepartments(), "a", "CFO 2"), "b", "CFO 3");
    d = placePerson(d, "Amit@X.com", { departmentId: "a", as: "head" });
    d = placePerson(d, "nafis@x.com", { departmentId: "a", as: "head" });
    expect(d.departments[0]).toMatchObject({ head: "nafis@x.com", managers: ["amit@x.com"] });
    d = placePerson(d, "amit@x.com", { departmentId: "b", as: "member" });
    expect(d.departments[0]!.managers).toEqual([]);
    expect(departmentOf(d, "AMIT@x.com")).toMatchObject({ department: { id: "b" }, as: "member" });
    d = placePerson(d, "amit@x.com", null);
    expect(departmentOf(d, "amit@x.com")).toBeNull();
    expect(() => placePerson(d, "z@x.com", { departmentId: "a", as: "boss" as never })).toThrow(/head, manager or member/);
  });
  it("parse drops bad entries and duplicates; bad JSON gives an empty board", () => {
    // bad JSON (or not a board) is an empty board marked unreadable, so department scope fails closed
    expect(parseDepartments("{oops")).toEqual({ ...emptyDepartments(), unreadable: true });
    expect(parseDepartments(JSON.stringify({ nope: 1 }))).toEqual({ ...emptyDepartments(), unreadable: true });
    expect(parseDepartments(null)).toEqual(emptyDepartments());
    const p = parseDepartments(JSON.stringify({ version: 4, departments: [{ id: "a", name: "A", head: "H@x.com", managers: ["h@x.com", "m@x.com"], members: ["bad", 3] }, { name: "no id" }] }));
    expect(p).toEqual({ version: 4, departments: [{ id: "a", name: "A", head: "h@x.com", managers: ["m@x.com"], members: [] }] });
  });
});

function setup() {
  const t = setupEnrichment({ env: { ALLOWED_EMAIL_DOMAINS: "x.com" } });
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}

describe("departments routes", () => {
  it("admins build the board; managers and salespeople cannot see or change it", async () => {
    const t = setup();
    const ops = await t.login("ops_1");
    const add = await t.app.inject({ method: "POST", url: "/api/admin/departments", cookies: ops, payload: { name: "CFO 3" } });
    expect(add.statusCode).toBe(200);
    const id = add.json().departments[0].id as string;
    expect((await t.app.inject({ method: "POST", url: "/api/admin/departments", cookies: ops, payload: { name: "cfo 3" } })).statusCode).toBe(400);
    const placed = await t.app.inject({ method: "POST", url: "/api/admin/departments/place", cookies: ops, payload: { email: "Akshay@x.com", departmentId: id, as: "head" } });
    expect(placed.json().departments[0].head).toBe("akshay@x.com");
    expect((await t.app.inject({ method: "POST", url: "/api/admin/departments/place", cookies: ops, payload: { email: "nope", departmentId: id } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "PATCH", url: `/api/admin/departments/${id}`, cookies: ops, payload: { name: "CFO Three" } })).json().departments[0].name).toBe("CFO Three");
    const got = (await t.app.inject({ method: "GET", url: "/api/admin/departments", cookies: ops })).json();
    expect(got.departments[0]).toMatchObject({ name: "CFO Three", head: "akshay@x.com" });
    expect(Array.isArray(got.people)).toBe(true);
    for (const who of ["mgr_1", "rep_1"]) {
      const c = await t.login(who);
      expect((await t.app.inject({ method: "GET", url: "/api/admin/departments", cookies: c })).statusCode).toBe(403);
      expect((await t.app.inject({ method: "POST", url: "/api/admin/departments", cookies: c, payload: { name: "X" } })).statusCode).toBe(403);
    }
    expect((await t.app.inject({ method: "DELETE", url: `/api/admin/departments/${id}`, cookies: ops })).json().departments).toEqual([]);
    expect((await t.app.inject({ method: "DELETE", url: `/api/admin/departments/${id}`, cookies: ops })).statusCode).toBe(404);
  });
});
