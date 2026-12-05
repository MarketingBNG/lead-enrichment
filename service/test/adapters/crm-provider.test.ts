/**
 * The CRM setting: CRM_PROVIDER picks the CRM in one place, CRM_READ_ONLY is the neutral name of the read-only switch
 * (ZOHO_READ_ONLY keeps working), and production refuses to start without the chosen CRM's keys.
 * A wrong default here stops the service or, worse, switches writing on, so every combination is pinned.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CRM_LABEL, CRM_PROVIDERS, EnvConfig } from "../../src/config/schema.js";
import { loadAppConfig } from "../../src/config/load.js";
import { buildDeps, CRM_ADAPTERS, MissingCredentialsError } from "../../src/container.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { setupEnrichment } from "../enrichment/helpers.js";
import { makeTestDeps } from "../helpers/deps.js";

const CONFIG_DIR = fileURLToPath(new URL("../../../config", import.meta.url));
const PROD = { NODE_ENV: "production", SERVICE_SHARED_SECRET: "x".repeat(32), ALLOWED_EMAIL_DOMAINS: "example.com", SESSION_SECRET: "y".repeat(32), STORE: "postgres", DATABASE_URL: "postgres://u:p@localhost:5432/db" };

describe("CRM_PROVIDER", () => {
  it("defaults to Zoho; blank and upper case are accepted", () => {
    expect(EnvConfig.parse({}).CRM_PROVIDER).toBe("zoho");
    expect(EnvConfig.parse({ CRM_PROVIDER: "" }).CRM_PROVIDER).toBe("zoho");
    expect(EnvConfig.parse({ CRM_PROVIDER: "   " }).CRM_PROVIDER).toBe("zoho");
    expect(EnvConfig.parse({ CRM_PROVIDER: " Zoho " }).CRM_PROVIDER).toBe("zoho");
  });

  it("an unknown CRM stops the start with a message that names the setting", () => {
    const r = EnvConfig.safeParse({ CRM_PROVIDER: "hubspot" });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("CRM_PROVIDER");
  });

  it("every listed CRM has a name, an adapter and a mapping file that loads", () => {
    for (const p of CRM_PROVIDERS) {
      expect(CRM_LABEL[p]).toBeTruthy();
      expect(CRM_ADAPTERS[p].requiredEnv.length).toBeGreaterThan(0);
      expect(loadAppConfig(CONFIG_DIR, p).zoho).toBeTruthy();
    }
    // The default argument is today's behaviour.
    expect(loadAppConfig(CONFIG_DIR)).toEqual(loadAppConfig(CONFIG_DIR, "zoho"));
  });
});

describe("read-only switch under both names", () => {
  const ro = (env: Record<string, string>) => { const e = EnvConfig.parse(env); return [e.CRM_READ_ONLY, e.ZOHO_READ_ONLY]; };

  it("is read-only when neither name is set", () => {
    expect(ro({})).toEqual([true, true]);
  });

  it("either name alone sets it, and both names always carry the same value", () => {
    expect(ro({ ZOHO_READ_ONLY: "false" })).toEqual([false, false]);
    expect(ro({ ZOHO_READ_ONLY: "true" })).toEqual([true, true]);
    expect(ro({ CRM_READ_ONLY: "false" })).toEqual([false, false]);
    expect(ro({ CRM_READ_ONLY: "true" })).toEqual([true, true]);
    expect(ro({ CRM_READ_ONLY: "false", ZOHO_READ_ONLY: "false" })).toEqual([false, false]);
    expect(ro({ CRM_READ_ONLY: "true", ZOHO_READ_ONLY: "true" })).toEqual([true, true]);
  });

  it("refuses to start when the two names disagree, whichever way round", () => {
    for (const env of [{ CRM_READ_ONLY: "false", ZOHO_READ_ONLY: "true" }, { CRM_READ_ONLY: "true", ZOHO_READ_ONLY: "false" }]) {
      const r = EnvConfig.safeParse(env);
      expect(r.success).toBe(false);
      expect(JSON.stringify(r.error?.issues)).toContain("disagree");
    }
  });

  it("a value that is not true or false is refused, never read as writable", () => {
    for (const v of ["", "0", "no", "False", "FALSE"]) {
      expect(EnvConfig.safeParse({ CRM_READ_ONLY: v }).success).toBe(false);
      expect(EnvConfig.safeParse({ ZOHO_READ_ONLY: v }).success).toBe(false);
    }
  });
});

describe("buildDeps picks the CRM from the setting", () => {
  it("production without the chosen CRM's keys refuses to start and lists them", async () => {
    const t = makeTestDeps({});
    const err = await buildDeps(EnvConfig.parse(PROD), t.config, { log: t.log }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MissingCredentialsError);
    expect((err as MissingCredentialsError).missing).toEqual(["ZOHO_CLIENT_ID", "ZOHO_CLIENT_SECRET", "ZOHO_REFRESH_TOKEN"]);
    // One key missing is still missing.
    const partial = await buildDeps(EnvConfig.parse({ ...PROD, ZOHO_CLIENT_ID: "a", ZOHO_CLIENT_SECRET: "b" }), t.config, { log: t.log }).catch((e: unknown) => e);
    expect(partial).toBeInstanceOf(MissingCredentialsError);
  });

  it("with the keys the real adapter is built, wrapped read-only by default", async () => {
    const t = makeTestDeps({});
    const keys = { NODE_ENV: "test", ZOHO_CLIENT_ID: "a", ZOHO_CLIENT_SECRET: "b", ZOHO_REFRESH_TOKEN: "c" };
    const ro = await buildDeps(EnvConfig.parse(keys), t.config, { log: t.log, stores: t.deps.stores });
    expect(ro.crm.constructor.name).toBe("OverlayCrm");
    expect(ro.crm.readOnly).toBe(true);
    expect(ro.config.policy.connectedChannels).toEqual([]);
    const rw = await buildDeps(EnvConfig.parse({ ...keys, CRM_READ_ONLY: "false" }), t.config, { log: t.log, stores: t.deps.stores });
    expect(rw.crm.constructor.name).not.toBe("OverlayCrm");
    const old = await buildDeps(EnvConfig.parse({ ...keys, ZOHO_READ_ONLY: "false" }), t.config, { log: t.log, stores: t.deps.stores });
    expect(old.crm.constructor.name).not.toBe("OverlayCrm");
  });

  it("without keys outside production the demo CRM is used, still read-only", async () => {
    const t = makeTestDeps({});
    const d = await buildDeps(EnvConfig.parse({ NODE_ENV: "test" }), t.config, { log: t.log });
    expect(d.crm.constructor.name).toBe("OverlayCrm");
  });
});

describe("GET /api/me", () => {
  it("tells the screens which CRM is connected and that it is read-only", async () => {
    const t = setupEnrichment({});
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const login = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } });
    const cookies = { [SESSION_COOKIE]: login.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    const me = (await app.inject({ method: "GET", url: "/api/me", cookies })).json();
    expect(me.crm).toEqual({ provider: "zoho", name: "Zoho CRM", readOnly: true });
  });
});
