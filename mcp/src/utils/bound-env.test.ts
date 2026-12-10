import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockBinding, mockSource, mockApiKey } = vi.hoisted(() => ({
  mockBinding: vi.fn(),
  mockSource: vi.fn(),
  mockApiKey: vi.fn(),
}));

vi.mock("../auth.js", () => ({
  getCredentialBinding: mockBinding,
  getCredentialSource: mockSource,
  getCloudBaseApiKeyFromEnv: mockApiKey,
}));

import {
  assertEnvIdAllowed,
  getBoundEnvId,
  isSingleEnvCredential,
} from "./bound-env.js";
import { isToolPayloadError } from "./tool-result.js";

function captureError(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

function credentialPayload(error: unknown): Record<string, unknown> {
  expect(isToolPayloadError(error)).toBe(true);
  return (error as { payload: Record<string, unknown> }).payload;
}

describe("getBoundEnvId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.CLOUDBASE_LOCAL_ENDPOINT;
    mockBinding.mockReturnValue({ scope: "account" });
    mockSource.mockReturnValue(null);
    mockApiKey.mockReturnValue(undefined);
  });

  it("is null for account-level credentials", () => {
    expect(getBoundEnvId()).toBeNull();
  });

  it("reads the credential file's own binding", () => {
    mockBinding.mockReturnValue({ scope: "env", envId: "env-file" });
    expect(getBoundEnvId()).toBe("env-file");
  });

  it("falls back to the host-injected pair when the file carries no envId", () => {
    mockBinding.mockReturnValue({ scope: "env" });
    mockSource.mockReturnValue("env");
    mockApiKey.mockReturnValue("key");
    process.env.CLOUDBASE_ENV_ID = "env-host";
    expect(getBoundEnvId()).toBe("env-host");
  });

  it("ignores a declared env var on account-level credentials", () => {
    // env use / shell export only states a preference; it is not a boundary.
    process.env.CLOUDBASE_ENV_ID = "env-declared-only";
    expect(getBoundEnvId()).toBeNull();
  });

  it("uses the host's declared scope as the pin when the host supplies one", () => {
    expect(
      getBoundEnvId({ credentialScope: "env", boundEnvId: "env-hosted" }),
    ).toBe("env-hosted");
  });

  it("lets the host's declaration outrank a stale local binding", () => {
    // A hosted request must not be judged by whichever API key this process
    // happened to log in with earlier.
    mockBinding.mockReturnValue({ scope: "env", envId: "env-stale" });
    expect(
      getBoundEnvId({ credentialScope: "env", boundEnvId: "env-hosted" }),
    ).toBe("env-hosted");
  });

  it("does not take the pin from a per-call envId", () => {
    // Call sites copy host options and override envId to target another
    // environment. Reading envId here would move the boundary with the target.
    const overridden = {
      credentialScope: "env" as const,
      boundEnvId: "env-hosted",
      envId: "env-other",
    };
    expect(getBoundEnvId(overridden)).toBe("env-hosted");
    const declarationOnly = { credentialScope: "env" as const, envId: "env-other" };
    expect(getBoundEnvId(declarationOnly)).toBeNull();
  });

  it("returns no pin when the host brought its own credential", () => {
    mockBinding.mockReturnValue({ scope: "env", envId: "env-stale" });
    expect(getBoundEnvId({ secretId: "id", secretKey: "key" })).toBeNull();
    expect(getBoundEnvId({ requestFn: () => ({}) })).toBeNull();
  });

  it("drops placeholder ids", () => {
    mockBinding.mockReturnValue({ scope: "env", envId: "undefined" });
    expect(getBoundEnvId()).toBeNull();
  });
});

describe("assertEnvIdAllowed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.CLOUDBASE_LOCAL_ENDPOINT;
    mockBinding.mockReturnValue({ scope: "env", envId: "env-pinned" });
    mockSource.mockReturnValue("global");
    mockApiKey.mockReturnValue(undefined);
  });

  it("passes when the target matches the pin", () => {
    expect(() => assertEnvIdAllowed("env-pinned")).not.toThrow();
  });

  it("passes when there is no target yet", () => {
    expect(() => assertEnvIdAllowed(undefined)).not.toThrow();
    expect(() => assertEnvIdAllowed("")).not.toThrow();
    expect(() => assertEnvIdAllowed("unknown")).not.toThrow();
  });

  it("rejects a different environment with an attributable payload", () => {
    const payload = credentialPayload(
      captureError(() => assertEnvIdAllowed("env-other")),
    );
    expect(payload.code).toBe("CREDENTIAL_SCOPE_LIMITED");
    expect(payload.bound_env_id).toBe("env-pinned");
    expect(payload.requested_env_id).toBe("env-other");
    expect(payload.next_step).toMatchObject({
      tool: "auth",
      action: "set_env",
      suggested_args: { action: "set_env", envId: "env-pinned" },
    });
    // A re-login suggestion is deliberately absent: start_auth short-circuits
    // to AUTH_READY while an env-level key login exists, and logout cannot
    // clear a host-injected key.
    expect(payload).not.toHaveProperty("next_steps");
  });

  it("stays out of the way for account-level credentials", () => {
    mockBinding.mockReturnValue({ scope: "account" });
    expect(() => assertEnvIdAllowed("env-any")).not.toThrow();
  });

  it("accepts the construction path when the resolved env matches the host snapshot", () => {
    // Hosted installs own the credential: the file has no binding, so the pin
    // comes from the host snapshot. The construction path checks the resolved
    // envId against it; equal values pass.
    mockBinding.mockReturnValue({ scope: "account" });
    expect(() =>
      assertEnvIdAllowed("env-hosted", {
        credentialScope: "env",
        boundEnvId: "env-hosted",
      }),
    ).not.toThrow();
  });

  it("rejects the construction path when a call site overrode envId", () => {
    // Regression: spreading host options with `envId: target` used to make the
    // pin follow the target, so the guard could never fire. The snapshot keeps
    // the boundary at the declared environment.
    mockBinding.mockReturnValue({ scope: "account" });
    const overridden = {
      credentialScope: "env" as const,
      boundEnvId: "env-a",
      envId: "env-b",
    };
    const payload = credentialPayload(
      captureError(() => assertEnvIdAllowed("env-b", overridden)),
    );
    expect(payload.bound_env_id).toBe("env-a");
    expect(payload.requested_env_id).toBe("env-b");
  });

  it("judges a hosted request by the host's pin, not a stale local one", () => {
    mockBinding.mockReturnValue({ scope: "env", envId: "env-stale" });
    const host = { credentialScope: "env" as const, boundEnvId: "env-hosted" };
    expect(() => assertEnvIdAllowed("env-hosted", host)).not.toThrow();
    const payload = credentialPayload(
      captureError(() => assertEnvIdAllowed("env-stale", host)),
    );
    expect(payload.bound_env_id).toBe("env-hosted");
    expect(payload.requested_env_id).toBe("env-stale");
  });

  it("does not judge a host-signed request against the local binding", () => {
    mockBinding.mockReturnValue({ scope: "env", envId: "env-stale" });
    expect(() =>
      assertEnvIdAllowed("env-any", { secretId: "id", secretKey: "key" }),
    ).not.toThrow();
  });

  it("uses the injected env var pair as the pin when the file carries none", () => {
    mockBinding.mockReturnValue({ scope: "env" });
    mockSource.mockReturnValue("env");
    mockApiKey.mockReturnValue("key");
    process.env.CLOUDBASE_ENV_ID = "env-injected";
    expect(() => assertEnvIdAllowed("env-injected")).not.toThrow();
    const payload = credentialPayload(
      captureError(() => assertEnvIdAllowed("env-other")),
    );
    expect(payload.bound_env_id).toBe("env-injected");
  });

  it("rejects a tool argument that leaves the host pin", () => {
    mockBinding.mockReturnValue({ scope: "account" });
    const payload = credentialPayload(
      captureError(() =>
        assertEnvIdAllowed("env-other", {
          credentialScope: "env",
          boundEnvId: "env-hosted",
        }),
      ),
    );
    expect(payload.code).toBe("CREDENTIAL_SCOPE_LIMITED");
    expect(payload.bound_env_id).toBe("env-hosted");
  });
});

describe("isSingleEnvCredential", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CLOUDBASE_ENV_ID;
    delete process.env.CLOUDBASE_LOCAL_ENDPOINT;
    mockBinding.mockReturnValue({ scope: "account" });
    mockSource.mockReturnValue(null);
    mockApiKey.mockReturnValue(undefined);
  });

  it("trusts the credential file", () => {
    mockBinding.mockReturnValue({ scope: "env", envId: "env-file" });
    expect(isSingleEnvCredential()).toBe(true);
  });

  it("trusts a host-declared scope", () => {
    expect(isSingleEnvCredential({ credentialScope: "env" })).toBe(true);
  });

  it("trusts an injected API Key pair", () => {
    mockSource.mockReturnValue("project");
    mockApiKey.mockReturnValue("key");
    process.env.CLOUDBASE_ENV_ID = "env-host";
    expect(isSingleEnvCredential()).toBe(true);
  });

  it("is false for account-level credentials", () => {
    expect(isSingleEnvCredential()).toBe(false);
  });
});
