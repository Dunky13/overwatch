import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parseEnv, RawEnv } from "../src/env.ts";
import { baseEnv } from "./helpers.ts";

const prodAuth = {
  DATABASE_PATH: "/data/hub.sqlite",
  PUBLIC_URL: "https://overwatch.example.net",
  NODE_ENV: "production",
  OIDC_ISSUER: "https://auth.example.net/application/o/overwatch/",
  OIDC_CLIENT_ID: "id",
  OIDC_CLIENT_SECRET: "s",
  OWNER_EMAIL: "Me@Example.com",
  BETTER_AUTH_SECRET: "x".repeat(32),
};

describe("env parsing", () => {
  it("fails fast on missing required config", () => {
    expect(() => parseEnv({ PUBLIC_URL: "http://x" })).toThrow(/DATABASE_PATH/);
    expect(() => parseEnv({ DATABASE_PATH: "x" })).toThrow(/PUBLIC_URL/);
  });

  it("requires auth config unless dev auth is on", () => {
    expect(() => parseEnv({ DATABASE_PATH: "x", PUBLIC_URL: "http://x" })).toThrow(/OIDC_ISSUER/);
    expect(parseEnv(baseEnv).devAuth).toBe(true);
    expect(parseEnv(prodAuth).oidc?.ownerEmail).toBe("me@example.com");
  });

  it("refuses dev auth in production", () => {
    expect(() => parseEnv({ ...prodAuth, OVERWATCH_DEV_AUTH: "1" })).toThrow(/not allowed with NODE_ENV=production/);
  });

  it("dry-run is on unless the value is literally 'false'", () => {
    expect(parseEnv(baseEnv).dryRun).toBe(true);
    for (const v of ["", "0", "no", "FALSE", "False"])
      expect(parseEnv({ ...baseEnv, OVERWATCH_DRY_RUN: v }).dryRun).toBe(true);
    expect(parseEnv({ ...baseEnv, OVERWATCH_DRY_RUN: "false" }).dryRun).toBe(false);
  });

  it("validates FORGES JSON and reports partial integration config", () => {
    expect(() => parseEnv({ ...baseEnv, FORGES: "not json" })).toThrow(/FORGES/);
    expect(() =>
      parseEnv({ ...baseEnv, FORGES: '[{"name":"x","kind":"svn","url":"http://x","tokenEnv":"T"}]' }),
    ).toThrow(/FORGES/);
    const env = parseEnv({
      ...baseEnv,
      FORGES: '[{"name":"git","kind":"forgejo","url":"https://git.test","tokenEnv":"FORGEJO_TOKEN"}]',
      FORGEJO_TOKEN: "t",
      PROXMOX_URL: "https://pve",
    });
    expect(env.forges[0]?.token).toBe("t");
    expect(env.proxmox).toBeNull();
    expect(env.partial.proxmox).toEqual(["PROXMOX_TOKEN_ID", "PROXMOX_TOKEN_SECRET"]);
  });
});

describe("deploy/hub.env.example", () => {
  const text = readFileSync(new URL("../../../deploy/hub.env.example", import.meta.url), "utf8");
  it("documents every environment variable", () => {
    for (const key of Object.keys(RawEnv.shape)) expect(text, key).toMatch(new RegExp(`^#?\\s*${key}=`, "m"));
  });
  it("treats empty values as unset", () => {
    expect(parseEnv({ ...baseEnv, OIDC_ISSUER: "", PROXMOX_URL: "" }).partial).toEqual({});
  });
});

describe("SITE_LOCAL_DNS", () => {
  it("defaults to wildcard and fails fast for unbound without SITE_CADDY_IP", () => {
    expect(parseEnv(baseEnv).site.localDns).toBe("wildcard");
    expect(() => parseEnv({ ...baseEnv, SITE_LOCAL_DNS: "unbound" })).toThrow(/SITE_CADDY_IP/);
    expect(parseEnv({ ...baseEnv, SITE_LOCAL_DNS: "unbound", SITE_CADDY_IP: "10.100.80.1" }).site.localDns).toBe(
      "unbound",
    );
  });
});
