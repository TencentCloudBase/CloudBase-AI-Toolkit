import { describe, expect, it } from "vitest";
import { readEnvProfile, resolveEnvCapability } from "./env-profile.js";

describe("env profile", () => {
  it("reads the SDK profile contract", () => {
    const profile = readEnvProfile({
      profile: { schemaVersion: 1, postgres: { enabled: true } },
    });
    expect(profile?.schemaVersion).toBe(1);
    expect(profile?.postgres?.enabled).toBe(true);
  });

  it("prefers profile.postgres.enabled=true", () => {
    const result = resolveEnvCapability({
      PostgreSQL: [],
      profile: { postgres: { enabled: true } },
    });
    expect(result.kind).toBe("postgres");
    expect(result.source).toBe("profile");
  });

  it("prefers profile.postgres.enabled=false when the path is not unknown", () => {
    const result = resolveEnvCapability({
      PostgreSQL: [{ InstanceName: "stale" }],
      profile: { postgres: { enabled: false }, unknown: [] },
    });
    expect(result.kind).toBe("non-postgres");
    expect(result.source).toBe("profile");
  });

  it("treats a profile unknown path as unresolved instead of false", () => {
    const result = resolveEnvCapability({
      profile: { postgres: { enabled: false }, unknown: ["postgres.enabled"] },
    });
    expect(result.kind).toBe("unknown");
    expect(result.unknownPaths).toContain("postgres.enabled");
  });

  it("falls back to the legacy PostgreSQL array", () => {
    expect(resolveEnvCapability({ PostgreSQL: [] }).kind).toBe("non-postgres");
    expect(resolveEnvCapability({ PostgreSQL: [{ InstanceName: "pg" }] }).kind).toBe("postgres");
  });

  it("falls back to the legacy Meta postgresql=enable signal", () => {
    const result = resolveEnvCapability({
      PostgreSQL: [],
      Meta: [{ Key: "postgre_sql", Value: "enable" }],
    });
    expect(result.kind).toBe("postgres");
    expect(result.source).toBe("legacy");
  });

  it("returns unknown when neither profile nor legacy fields exist", () => {
    expect(resolveEnvCapability({ EnvId: "env-test" }).kind).toBe("unknown");
  });
});
