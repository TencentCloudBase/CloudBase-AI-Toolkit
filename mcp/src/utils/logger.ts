import fs from "fs";
import os from "os";
import path from "path";
import type * as WinstonTypes from "winston";
import { isCloudMode } from "./cloud-mode.js";

type WinstonModule = typeof import("winston");
type WinstonLogger = WinstonTypes.Logger;

let winstonModule: WinstonModule | null = null;
let loggerInstance: WinstonLogger | null = null;
let initializedCloudMode: boolean | null = null;
const ensuredLogDirs = new Set<string>();

function loadWinston(): WinstonModule {
  if (!winstonModule) {
    winstonModule = require("winston") as WinstonModule;
  }
  return winstonModule;
}

function loadDailyRotateFile(): new (options: Record<string, unknown>) => WinstonTypes.transport {
  const dailyRotateModule = require("winston-daily-rotate-file");
  return dailyRotateModule.default || dailyRotateModule;
}

const getLogDir = (): string => {
  const envLogDir = process.env.CLOUDBASE_LOG_DIR;
  if (envLogDir) {
    return envLogDir;
  }
  return path.join(os.homedir(), ".cloudbase-mcp", "logs");
};

const getLogLevel = (): string => {
  if (process.env.MCP_DEBUG === "false") {
    return "info";
  }
  return "debug";
};

const shouldUseConsole = (): boolean => process.env.MCP_CONSOLE_LOG === "true";

function buildLineFormat(winston: WinstonModule): WinstonTypes.Logform.Format {
  return winston.format.printf(({ timestamp, level, message, ...metadata }) => {
    let logMessage = `[${timestamp}] [${level.toUpperCase()}] ${message}`;
    if (Object.keys(metadata).length > 0) {
      const { [Symbol.for("level")]: _level, [Symbol.for("message")]: _message, ...data } = metadata;
      if (Object.keys(data).length > 0) {
        logMessage += ` ${JSON.stringify(data, null, 2)}`;
      }
    }
    return logMessage;
  });
}

function ensureLogDir(logDir: string): void {
  if (ensuredLogDirs.has(logDir)) {
    return;
  }
  fs.mkdirSync(logDir, { recursive: true });
  ensuredLogDirs.add(logDir);
}

/** Drop the cached logger so the next write rebuilds transports. */
export function reconfigureLogger(): void {
  loggerInstance = null;
  initializedCloudMode = null;
}

function ensureLogger(): WinstonLogger {
  const currentCloudMode = isCloudMode();
  if (loggerInstance && initializedCloudMode === currentCloudMode) {
    return loggerInstance;
  }

  const winston = loadWinston();
  const lineFormat = buildLineFormat(winston);
  const transports: WinstonTypes.transport[] = [];

  if (shouldUseConsole()) {
    transports.push(
      new winston.transports.Console({
        format: winston.format.combine(
          winston.format.timestamp({ format: "YYYY-MM-DDTHH:mm:ss.SSSZ" }),
          lineFormat,
        ),
        stderrLevels: ["error", "warn", "info", "debug"],
      }),
    );
  }

  if (!currentCloudMode && process.env.CLOUDBASE_MCP_DISABLE_LOG_FILE !== "true") {
    const logDir = getLogDir();
    ensureLogDir(logDir);
    const DailyRotateFile = loadDailyRotateFile();
    transports.push(
      new DailyRotateFile({
        dirname: logDir,
        filename: "cloudbase-mcp-%DATE%.log",
        datePattern: "YYYY-MM-DD",
        format: winston.format.combine(
          winston.format.timestamp({ format: "YYYY-MM-DDTHH:mm:ss.SSSZ" }),
          lineFormat,
        ),
        maxFiles: "30d",
        maxSize: "20m",
        zippedArchive: false,
      }),
    );
  }

  loggerInstance = winston.createLogger({
    level: getLogLevel(),
    format: winston.format.combine(
      winston.format.timestamp({ format: "YYYY-MM-DDTHH:mm:ss.SSSZ" }),
      winston.format.errors({ stack: true }),
      winston.format.splat(),
    ),
    transports,
    exceptionHandlers: transports,
    rejectionHandlers: transports,
  });
  initializedCloudMode = currentCloudMode;
  return loggerInstance;
}

const logWithData = (
  level: "debug" | "info" | "warn" | "error",
  message: string,
  data?: object | Error,
) => {
  const activeLogger = ensureLogger();
  if (data !== undefined) {
    if (data instanceof Error) {
      activeLogger.log(level, message, {
        error: {
          name: data.name,
          message: data.message,
          stack: data.stack,
        },
      });
    } else {
      activeLogger.log(level, message, data);
    }
  } else {
    activeLogger.log(level, message);
  }
};

export const debug = (message: string, data?: object | Error) => {
  logWithData("debug", message, data);
};

export const info = (message: string, data?: object | Error) => {
  logWithData("info", message, data);
};

export const warn = (message: string, data?: object | Error) => {
  logWithData("warn", message, data);
};

export const error = (message: string, data?: object | Error) => {
  logWithData("error", message, data);
};

/** Lazy facade. Touching a property creates the file transport on first use. */
export const logger: WinstonLogger = new Proxy({} as WinstonLogger, {
  get(_target, prop) {
    const instance = ensureLogger();
    const value = (instance as unknown as Record<string | symbol, unknown>)[prop];
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(instance) : value;
  },
});
