import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const logDir = path.join(os.tmpdir(), `cloudbase-mcp-logger-${process.pid}`);

describe("logger lazy file init", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    delete process.env.CLOUDBASE_LOG_DIR;
    delete process.env.CLOUDBASE_MCP_DISABLE_LOG_FILE;
    delete process.env.MCP_CONSOLE_LOG;
    delete process.env.CLOUDBASE_MCP_CLOUD_MODE;
    delete process.env.MCP_CLOUD_MODE;
  });

  it("does not create the log directory on import", async () => {
    vi.resetModules();
    const mkdirSync = vi.spyOn(fs, "mkdirSync");
    process.env.CLOUDBASE_LOG_DIR = logDir;
    await import("./logger.js");
    expect(mkdirSync).not.toHaveBeenCalled();
  });

  it("creates the log directory on the first file write", async () => {
    vi.resetModules();
    const mkdirSync = vi.spyOn(fs, "mkdirSync");
    process.env.CLOUDBASE_LOG_DIR = logDir;
    const logger = await import("./logger.js");
    logger.info("wave0 lazy log");
    expect(mkdirSync).toHaveBeenCalled();
    const dirs = mkdirSync.mock.calls.map((call) => String(call[0]));
    expect(dirs).toContain(logDir);
  });

  it("does not create a log directory in cloud mode or when file logs are disabled", async () => {
    vi.resetModules();
    const mkdirSync = vi.spyOn(fs, "mkdirSync");
    process.env.CLOUDBASE_LOG_DIR = logDir;
    process.env.CLOUDBASE_MCP_CLOUD_MODE = "true";
    const logger = await import("./logger.js");
    logger.info("cloud mode");
    expect(mkdirSync).not.toHaveBeenCalled();

    vi.resetModules();
    delete process.env.CLOUDBASE_MCP_CLOUD_MODE;
    process.env.CLOUDBASE_MCP_DISABLE_LOG_FILE = "true";
    const disabled = await import("./logger.js");
    disabled.info("disabled file log");
    expect(mkdirSync).not.toHaveBeenCalled();
  });
});
