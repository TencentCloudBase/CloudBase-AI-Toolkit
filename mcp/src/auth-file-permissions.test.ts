import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tightenCredentialFilePermissions } from "./auth.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("tightenCredentialFilePermissions", () => {
  it("tightens a 0644 auth.json file to 0600 on POSIX platforms", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "cb-auth-perm-"));
    tempDirs.push(dir);
    const authFile = join(dir, "auth.json");
    writeFileSync(authFile, '{"credential":{}}', "utf8");
    chmodSync(authFile, 0o644);

    const changed = tightenCredentialFilePermissions(authFile);
    expect(changed).toBe(true);
    expect(statSync(authFile).mode & 0o777).toBe(0o600);

    // Second call is a no-op once already 0600
    expect(tightenCredentialFilePermissions(authFile)).toBe(false);
  });

  it("returns false without throwing when the credential file does not exist", () => {
    const missing = join(tmpdir(), `nonexistent-cb-auth-${Date.now()}.json`);
    expect(tightenCredentialFilePermissions(missing)).toBe(false);
  });
});
