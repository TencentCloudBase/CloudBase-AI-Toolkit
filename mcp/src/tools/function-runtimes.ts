import { t } from "../i18n/index.js";
import { debug } from "../utils/logger.js";

/**
 * 环境的函数底座类型（对齐 DescribeEnvInfo 返回的 `EnvBaseInfo.Functions[0].Backend`）。
 *
 * - `'cbf'`：CloudBase 自研云函数底座（严格小写匹配）
 * - `'scf'`：经典 SCF 底座（默认兜底）
 */
export type FunctionBackend = "cbf" | "scf";

/**
 * SCF 底座支持的完整运行环境列表（同时作为向后兼容的公开导出常量）。
 */
export const SUPPORTED_RUNTIMES = {
  nodejs: [
    "Nodejs24.11",
    "Nodejs22.21",
    "Nodejs20.19",
    "Nodejs18.15",
    "Nodejs16.13",
    "Nodejs14.18",
    "Nodejs12.16",
    "Nodejs10.15",
    "Nodejs8.9",
  ],
  python: [
    "Python3.10",
    "Python3.9",
    "Python3.7",
    "Python3.6",
    "Python2.7",
  ],
  php: [
    "Php8.0",
    "Php7.4",
    "Php7.2",
  ],
  java: [
    "Java8",
    "Java11",
  ],
  golang: [
    "Golang1",
  ],
} as const;

export const ALL_SUPPORTED_RUNTIMES = Object.values(SUPPORTED_RUNTIMES).flat();
export const DEFAULT_RUNTIME = "Nodejs18.15";

export const RECOMMENDED_RUNTIMES = {
  nodejs: "Nodejs18.15",
  python: "Python3.9",
  php: "Php7.4",
  java: "Java11",
  golang: "Golang1",
} as const;

export const SUPPORTED_NODEJS_RUNTIMES = SUPPORTED_RUNTIMES.nodejs;
export const DEFAULT_NODEJS_RUNTIME = DEFAULT_RUNTIME;

/**
 * CBF（云开发云函数，`Functions[0].Backend === 'cbf'`）底座支持的运行环境白名单。
 *
 * 与 `@cloudbase/manager-node` 的 `CBF_ALLOWED_RUNTIMES` 及 CLI 的 `CBF_RUNTIME_OPTIONS` 对齐：
 * 服务端当前仅提供 `Nodejs24.11`，且作为 CBF 环境下的默认运行时。
 */
export const CBF_SUPPORTED_RUNTIMES = {
  nodejs: ["Nodejs24.11"],
} as const;

export const CBF_ALL_SUPPORTED_RUNTIMES = Object.values(
  CBF_SUPPORTED_RUNTIMES,
).flat();
export const CBF_DEFAULT_RUNTIME = CBF_SUPPORTED_RUNTIMES.nodejs[0];
export const CBF_SUPPORTED_NODEJS_RUNTIMES = CBF_SUPPORTED_RUNTIMES.nodejs;

/**
 * CBF（云开发云函数）实例规格档位。
 *
 * 注意：2 核 4 GB 档提交 `memorySize: 3072`（接口只认 `MemorySize`，由后端映射到 2C4G），
 * 不能直接用 `memorySize / 1024` 反推展示内存。
 */
export interface CbfInstanceSpec {
  memorySize: number;
  memoryGb: number;
  cpu: number;
  cu: number;
  pointsPerMinute: number;
}

export const CBF_INSTANCE_SPECS: readonly CbfInstanceSpec[] = [
  { memorySize: 1024, memoryGb: 1, cpu: 0.5, cu: 0.5, pointsPerMinute: 1.8 },
  { memorySize: 2048, memoryGb: 2, cpu: 1, cu: 1, pointsPerMinute: 3.7 },
  { memorySize: 3072, memoryGb: 4, cpu: 2, cu: 2, pointsPerMinute: 7.3 },
];

export const CBF_DEFAULT_MEMORY_SIZE = CBF_INSTANCE_SPECS[0].memorySize;
export const CBF_SUPPORTED_MEMORY_SIZES = [1024, 2048, 3072] as const;

export function getCbfInstanceSpec(
  memorySize: unknown,
): CbfInstanceSpec | undefined {
  if (typeof memorySize !== "number" || !Number.isFinite(memorySize)) {
    return undefined;
  }
  return CBF_INSTANCE_SPECS.find((spec) => spec.memorySize === memorySize);
}

export function formatCbfInstanceSpecList(): string {
  return CBF_INSTANCE_SPECS.map(
    (spec) =>
      `  ${spec.memorySize} (${spec.cpu} CPU / ${spec.memoryGb} GB, ${spec.cu} CU/h)`,
  ).join("\n");
}

export function resolveFunctionMemorySize(
  memorySize: unknown,
  backend: FunctionBackend = "scf",
  options?: { applyDefault?: boolean },
): number | undefined {
  if (memorySize === undefined || memorySize === null) {
    return backend === "cbf" && options?.applyDefault
      ? CBF_DEFAULT_MEMORY_SIZE
      : undefined;
  }

  if (typeof memorySize !== "number" || !Number.isInteger(memorySize)) {
    if (backend === "cbf") {
      throw new Error(
        t("functions.unsupportedMemorySizeForCbf", {
          memorySize: String(memorySize),
          specs: formatCbfInstanceSpecList(),
        }),
      );
    }
    throw new Error(
      t("functions.invalidMemorySize", { memorySize: String(memorySize) }),
    );
  }

  if (backend === "cbf") {
    if (!(CBF_SUPPORTED_MEMORY_SIZES as readonly number[]).includes(memorySize)) {
      throw new Error(
        t("functions.unsupportedMemorySizeForCbf", {
          memorySize: String(memorySize),
          specs: formatCbfInstanceSpecList(),
        }),
      );
    }
    return memorySize;
  }

  if (memorySize < 64 || memorySize > 3072) {
    throw new Error(
      t("functions.invalidMemorySize", { memorySize: String(memorySize) }),
    );
  }

  return memorySize;
}

export interface FunctionRuntimeInfo {
  backend: FunctionBackend;
  defaultRuntime: string;
  recommendedRuntime: string;
  nodejs: readonly string[];
  runtimes: Record<string, readonly string[]>;
  all: readonly string[];
  defaultMemorySize?: number;
  instanceSpecs?: readonly CbfInstanceSpec[];
}

export function getFunctionRuntimeInfo(
  backend: FunctionBackend = "scf",
): FunctionRuntimeInfo {
  if (backend === "cbf") {
    return {
      backend: "cbf",
      defaultRuntime: CBF_DEFAULT_RUNTIME,
      recommendedRuntime: CBF_DEFAULT_RUNTIME,
      nodejs: [...CBF_SUPPORTED_NODEJS_RUNTIMES],
      runtimes: {
        nodejs: [...CBF_SUPPORTED_RUNTIMES.nodejs],
      },
      all: [...CBF_ALL_SUPPORTED_RUNTIMES],
      defaultMemorySize: CBF_DEFAULT_MEMORY_SIZE,
      instanceSpecs: [...CBF_INSTANCE_SPECS],
    };
  }

  return {
    backend: "scf",
    defaultRuntime: DEFAULT_RUNTIME,
    recommendedRuntime: RECOMMENDED_RUNTIMES.nodejs,
    nodejs: [...SUPPORTED_NODEJS_RUNTIMES],
    runtimes: {
      nodejs: [...SUPPORTED_RUNTIMES.nodejs],
      python: [...SUPPORTED_RUNTIMES.python],
      php: [...SUPPORTED_RUNTIMES.php],
      java: [...SUPPORTED_RUNTIMES.java],
      golang: [...SUPPORTED_RUNTIMES.golang],
    },
    all: [...ALL_SUPPORTED_RUNTIMES],
  };
}

export function getSupportedRuntimesForBackend(
  backend: FunctionBackend = "scf",
): Record<string, readonly string[]> {
  return getFunctionRuntimeInfo(backend).runtimes;
}

export function getDefaultRuntimeForBackend(
  backend: FunctionBackend = "scf",
): string {
  return backend === "cbf" ? CBF_DEFAULT_RUNTIME : DEFAULT_RUNTIME;
}

export function formatRuntimeList(backend: FunctionBackend = "scf"): string {
  const runtimesMap = getSupportedRuntimesForBackend(backend);
  return Object.entries(runtimesMap)
    .map(([lang, runtimes]) => {
      const capitalizedLang = lang.charAt(0).toUpperCase() + lang.slice(1);
      return `  ${capitalizedLang}: ${runtimes.join(", ")}`;
    })
    .join("\n");
}

/**
 * 从 `EnvInfo` / `getEnvInfo()` / `DescribeEnvInfo` 返回体中提取函数底座类型。
 *
 * 与 CLI (`initFunctionBackend`) 和 manager-node (`Functions?.[0]?.Backend || 'scf'`) 保持一致：
 * 仅当 `Functions[0].Backend === 'cbf'`（严格大小写敏感）时判定为 `'cbf'`，其余一律兜底为 `'scf'`。
 */
export function extractFunctionBackend(envInfo: unknown): FunctionBackend {
  if (!envInfo || typeof envInfo !== "object") {
    return "scf";
  }

  const record = envInfo as {
    Functions?: Array<{ Backend?: unknown }>;
    EnvBaseInfo?: { Functions?: Array<{ Backend?: unknown }> };
    EnvInfo?: {
      Functions?: Array<{ Backend?: unknown }>;
      EnvBaseInfo?: { Functions?: Array<{ Backend?: unknown }> };
    };
    Response?: {
      EnvInfo?: {
        Functions?: Array<{ Backend?: unknown }>;
        EnvBaseInfo?: { Functions?: Array<{ Backend?: unknown }> };
      };
    };
  };

  const functions =
    record.Functions ??
    record.EnvBaseInfo?.Functions ??
    record.EnvInfo?.Functions ??
    record.EnvInfo?.EnvBaseInfo?.Functions ??
    record.Response?.EnvInfo?.Functions ??
    record.Response?.EnvInfo?.EnvBaseInfo?.Functions;

  return Array.isArray(functions) && functions[0]?.Backend === "cbf"
    ? "cbf"
    : "scf";
}

export type FunctionBackendManagerLike = {
  env?: {
    getEnvInfo?: () => Promise<unknown>;
  };
  commonService?: (
    service: string,
    version?: string,
  ) => {
    call: (args: {
      Action: string;
      Param: Record<string, unknown>;
    }) => Promise<unknown>;
  };
};

/**
 * 探测当前环境的函数底座类型（`'cbf'` | `'scf'`）。
 *
 * 优先走 Manager SDK `env.getEnvInfo()`（内部调用环境级 `DescribeEnvInfo`，同时兼容账号级与环境级凭据）；
 * 若调用方未提供 `env.getEnvInfo` 或调用失败，则尝试 `DescribeEnvInfo`；
 * 查询失败或字段缺失时按 `'scf'` 兜底，不阻断正常操作。
 */
export async function detectFunctionBackend(
  cloudbase: FunctionBackendManagerLike | undefined | null,
  envId?: string,
): Promise<FunctionBackend> {
  if (!cloudbase) {
    return "scf";
  }

  if (typeof cloudbase.env?.getEnvInfo === "function") {
    try {
      const envInfoResult = await cloudbase.env.getEnvInfo();
      return extractFunctionBackend(envInfoResult);
    } catch (error) {
      debug("detectFunctionBackend: env.getEnvInfo failed, falling back", {
        envId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (typeof cloudbase.commonService === "function" && envId) {
    try {
      const capiResult = await cloudbase
        .commonService("tcb", "2018-06-08")
        .call({
          Action: "DescribeEnvInfo",
          Param: { EnvId: envId },
        });
      return extractFunctionBackend(capiResult);
    } catch (error) {
      debug("detectFunctionBackend: DescribeEnvInfo failed, defaulting to scf", {
        envId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return "scf";
}
