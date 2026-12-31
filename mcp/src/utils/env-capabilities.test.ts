import { beforeEach, describe, expect, it, vi } from "vitest";

const { api, mockDerive, mockProvision } = vi.hoisted(() => ({
  api: {} as Record<string, unknown>,
  mockDerive: vi.fn(),
  mockProvision: vi.fn(),
}));

vi.mock("@cloudbase/manager-node", () => ({ default: api }));

import { authVersionFromDerived, resolveEnvCapability, versionOf } from "./env-capabilities.js";

describe("resolveEnvCapability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.deriveEnvCapabilities = mockDerive;
    api.postgresProvisionState = mockProvision;
    mockDerive.mockReturnValue({ Databases: [{ Version: "database" }] });
    mockProvision.mockReturnValue(true);
  });

  it("maps the SDK conclusion to postgres", () => {
    const resolved = resolveEnvCapability({ EnvId: "env-pg" });

    expect(resolved.kind).toBe("postgres");
    expect(resolved.derived).toEqual({ Databases: [{ Version: "database" }] });
  });

  it("maps a confirmed non-PG environment to non-postgres", () => {
    mockDerive.mockReturnValue({ Storages: [{ Version: "storage" }] });
    mockProvision.mockReturnValue(false);

    expect(resolveEnvCapability({ EnvId: "env-doc" }).kind).toBe("non-postgres");
  });

  it("keeps unknown as unknown instead of coercing to false", () => {
    mockDerive.mockReturnValue({});
    mockProvision.mockReturnValue("unknown");

    expect(resolveEnvCapability({ EnvId: "env-x" }).kind).toBe("unknown");
  });

  it("returns unknown when the SDK conclusion throws", () => {
    mockDerive.mockImplementation(() => {
      throw new Error("boom");
    });

    expect(resolveEnvCapability({ EnvId: "env-x" })).toEqual({
      kind: "unknown",
      authVersion: "unknown",
    });
  });

  it("passes the EnvInfo increment through untouched", () => {
    mockDerive.mockReturnValue({
      Databases: [{ InstanceId: "tnt-1", Version: "database" }],
      Storages: [{ Bucket: "b-1", Version: "storage_v2" }],
      Functions: [{ Name: "f", Backend: "cbf", Version: "function_v2" }],
      Auth: { AuthKind: "pg-auth", Version: "auth_v3" },
    });

    const resolved = resolveEnvCapability({});
    expect(resolved.derived?.Auth).toEqual({ AuthKind: "pg-auth", Version: "auth_v3" });
    expect(resolved.authVersion).toBe("auth_v3");
    expect(versionOf(resolved.derived, "Storages")).toBe("storage_v2");
    expect(versionOf(resolved.derived, "Functions")).toBe("function_v2");
  });

  it("reads auth generation only from derived Auth.Version", () => {
    mockDerive.mockReturnValue({ Auth: { AuthKind: "supabase-auth" } });
    mockProvision.mockReturnValue(true);

    expect(resolveEnvCapability({ Auth: { AuthKind: "supabase-auth" } }).authVersion).toBe(
      "unknown",
    );
    expect(authVersionFromDerived({ Auth: { Version: "auth_v4" } })).toBe("auth_v4");
    expect(authVersionFromDerived({ Auth: { AuthKind: "supabase-auth" } })).toBe("unknown");
  });
});

describe("stale SDK (capability functions missing)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete api.deriveEnvCapabilities;
    delete api.postgresProvisionState;
  });

  it("has no verdict instead of re-implementing the rules", () => {
    expect(
      resolveEnvCapability({ PostgreSQL: [{ InstanceName: "pg-1" }], Meta: [] }),
    ).toEqual({ kind: "unknown", authVersion: "unknown" });
    expect(resolveEnvCapability({ PostgreSQL: [], Meta: [] }).kind).toBe("unknown");
    expect(resolveEnvCapability(undefined).kind).toBe("unknown");
  });

  it("returns no derived increment", () => {
    expect(resolveEnvCapability({ PostgreSQL: [] }).derived).toBeUndefined();
  });
});

describe("versionOf", () => {
  it("reads the environment-level Version stamped on the first entry", () => {
    expect(versionOf({ Databases: [{ Version: "database" }] }, "Databases")).toBe("database");
    expect(versionOf({ Databases: [{ Version: "database_v2" }] }, "Databases")).toBe("database_v2");
  });

  it("returns undefined when the field is absent, empty, or unversioned", () => {
    expect(versionOf(undefined, "Databases")).toBeUndefined();
    expect(versionOf({}, "Storages")).toBeUndefined();
    expect(versionOf({ Storages: [] }, "Storages")).toBeUndefined();
    expect(versionOf({ Storages: [{ Bucket: "b" }] }, "Storages")).toBeUndefined();
    expect(versionOf({ Storages: "nope" }, "Storages")).toBeUndefined();
  });
});
