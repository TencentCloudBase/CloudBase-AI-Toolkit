/**
 * MCP adapter for function_v2 / SCF network configuration.
 *
 * Validation rules live in @cloudbase/manager-node. This module only merges
 * MCP inputs, maps SDK issue codes to stable FUNCTION_* envelopes, and
 * produces localized copy. User-facing text always says function_v2.
 */

import CloudBase from "@cloudbase/manager-node";
import { t } from "../i18n/index.js";
import type { FunctionBackend } from "./function-runtimes.js";

export type FunctionVpcInput = {
  vpcId?: string;
  subnetId?: string;
  securityGroupId?: string;
};

export type FunctionPublicNetConfigInput = {
  publicNetStatus?: "ENABLE" | "DISABLE";
  eipConfig?: {
    eipStatus?: "ENABLE" | "DISABLE";
  };
};

export type FunctionNetworkState = {
  vpcId?: string;
  subnetId?: string;
  securityGroupId?: string;
  publicNetStatus?: "ENABLE" | "DISABLE";
};

export type LocalizedNetworkIssue = {
  code: string;
  field?: string;
  message: string;
  solution: string[];
};

export type FunctionNetworkResolveParams = {
  VpcConfig?: {
    VpcId: string;
    SubnetId: string;
    SecurityGroupId: string;
  };
  PublicNetConfig?: {
    PublicNetStatus: "ENABLE" | "DISABLE";
  };
};

export type FunctionNetworkConfigSummary = {
  backend: FunctionBackend;
  vpcId: string | null;
  subnetId: string | null;
  securityGroupId: string | null;
  publicNetStatus: "ENABLE" | "DISABLE" | null;
  vpcName?: string;
  subnetName?: string;
  cidrBlock?: string;
};

export type MergeFunctionNetworkInput = {
  backend: FunctionBackend;
  mode: "create" | "update";
  current?: FunctionNetworkState;
  vpc?: FunctionVpcInput | null;
  publicNetConfig?: FunctionPublicNetConfigInput | null;
  noVpc?: boolean;
};

export type MergedFunctionNetworkInput = {
  vpc?: FunctionVpcInput | null;
  publicNetConfig?: FunctionPublicNetConfigInput | null;
  errors: LocalizedNetworkIssue[];
};

export type ResolvedFunctionNetwork = {
  errors: LocalizedNetworkIssue[];
  warnings: LocalizedNetworkIssue[];
  params: FunctionNetworkResolveParams;
};

export type HavipQuotaEnvelope = {
  success: false;
  errorCode: "HAVIP_QUOTA_EXCEEDED";
  message: string;
  data: {
    functionName?: string;
    guidance: string[];
    upstreamCode: "ResourceInsufficient.HAVIPQuota";
  };
};

export type FunctionNetworkInvalidEnvelope = {
  success: false;
  errorCode: "FUNCTION_NETWORK_INVALID";
  message: string;
  data: {
    functionName?: string;
    errors: LocalizedNetworkIssue[];
  };
};

const HAVIP_QUOTA_CODE = "ResourceInsufficient.HAVIPQuota";

const ISSUE_CODE_MAP: Record<string, string> = {
  CBF_VPC_SECURITY_GROUP_REQUIRED: "FUNCTION_VPC_SECURITY_GROUP_REQUIRED",
  CBF_VPC_INCOMPLETE: "FUNCTION_VPC_INCOMPLETE",
  CBF_PUBLIC_NET_REQUIRES_VPC: "FUNCTION_PUBLIC_NET_REQUIRES_VPC",
  CBF_PUBLIC_NET_INVALID: "FUNCTION_PUBLIC_NET_INVALID",
  CBF_VPC_SECURITY_GROUP_UNSUPPORTED: "FUNCTION_VPC_SECURITY_GROUP_UNSUPPORTED",
  SCF_VPC_SECURITY_GROUP_UNSUPPORTED: "FUNCTION_VPC_SECURITY_GROUP_UNSUPPORTED",
  CBF_EIP_UNSUPPORTED: "FUNCTION_EIP_UNSUPPORTED",
  CBF_CLOSE_VPC_ENABLES_PUBLIC_NET: "FUNCTION_CLOSE_VPC_ENABLES_PUBLIC_NET",
};

type NetworkSdk = {
  extractCbfNetworkState?: (detail: unknown) => FunctionNetworkState;
  validateAndResolveCbfNetwork?: (options: {
    input: {
      vpc?: FunctionVpcInput | null;
      publicNetConfig?: FunctionPublicNetConfigInput | null;
    };
    current?: FunctionNetworkState;
    mode: "create" | "update";
  }) => {
    params: FunctionNetworkResolveParams;
    warnings: Array<{ code: string; message: string; field?: string; solution?: string[] }>;
    errors: Array<{ code: string; message: string; field?: string; solution?: string[] }>;
  };
  validateScfNetworkInput?: (
    vpc?: FunctionVpcInput | null,
  ) => Array<{ code: string; message: string; field?: string; solution?: string[] }>;
  isNetworkValidationError?: (error: unknown) => boolean;
};

const sdk = CloudBase as unknown as NetworkSdk;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function issue(
  code: string,
  message: string,
  field: string | undefined,
  solution: string[],
): LocalizedNetworkIssue {
  return { code, field, message, solution };
}

function solutionsOf(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/** Map a manager-node issue code to the stable MCP FUNCTION_* code. */
export function mapNetworkIssueCode(code: string): string {
  return ISSUE_CODE_MAP[code] ?? code;
}

export function localizeNetworkIssue(raw: {
  code: string;
  message?: string;
  field?: string;
  solution?: string[];
}): LocalizedNetworkIssue {
  const code = mapNetworkIssueCode(raw.code);
  switch (code) {
    case "FUNCTION_VPC_SECURITY_GROUP_REQUIRED":
      return issue(
        code,
        t("functions.network.vpcSecurityGroupRequired"),
        raw.field ?? "vpc.securityGroupId",
        [t("functions.network.vpcSecurityGroupRequired.solution")],
      );
    case "FUNCTION_VPC_INCOMPLETE":
      return issue(
        code,
        t("functions.network.vpcIncomplete"),
        raw.field ?? "vpc",
        [t("functions.network.vpcIncomplete.solution")],
      );
    case "FUNCTION_PUBLIC_NET_REQUIRES_VPC":
      return issue(
        code,
        t("functions.network.publicNetRequiresVpc"),
        raw.field ?? "publicNetConfig.publicNetStatus",
        [t("functions.network.publicNetRequiresVpc.solution")],
      );
    case "FUNCTION_PUBLIC_NET_INVALID":
      return issue(
        code,
        t("functions.network.publicNetInvalid"),
        raw.field ?? "publicNetConfig.publicNetStatus",
        [t("functions.network.publicNetInvalid.solution")],
      );
    case "FUNCTION_VPC_SECURITY_GROUP_UNSUPPORTED":
      return issue(
        code,
        t("functions.network.vpcSecurityGroupUnsupported"),
        raw.field ?? "vpc.securityGroupId",
        [t("functions.network.vpcSecurityGroupUnsupported.solution")],
      );
    case "FUNCTION_PUBLIC_NET_UNSUPPORTED_ON_SCF":
      return issue(
        code,
        t("functions.network.publicNetUnsupportedOnScf"),
        raw.field ?? "publicNetConfig",
        [t("functions.network.publicNetUnsupportedOnScf.solution")],
      );
    case "FUNCTION_VPC_NO_VPC_CONFLICT":
      return issue(
        code,
        t("functions.network.noVpcConflict"),
        raw.field ?? "noVpc",
        [t("functions.network.noVpcConflict.solution")],
      );
    case "FUNCTION_EIP_UNSUPPORTED":
      return issue(
        code,
        t("functions.network.eipUnsupported"),
        raw.field ?? "publicNetConfig.eipConfig",
        [t("functions.network.eipUnsupported.solution")],
      );
    case "FUNCTION_CLOSE_VPC_ENABLES_PUBLIC_NET":
      return issue(
        code,
        t("functions.network.closeVpcEnablesPublicNet"),
        raw.field ?? "publicNetConfig.publicNetStatus",
        [t("functions.network.closeVpcEnablesPublicNet.solution")],
      );
    default:
      return issue(
        code,
        raw.message && !/\bcbf\b/i.test(raw.message)
          ? raw.message
          : t("functions.network.invalidGeneric"),
        raw.field,
        solutionsOf(raw.solution),
      );
  }
}

export function extractFunctionNetworkState(detail: unknown): FunctionNetworkState {
  if (typeof sdk.extractCbfNetworkState === "function") {
    return sdk.extractCbfNetworkState(detail) ?? {};
  }
  return {};
}

function isCloseVpcInput(vpc: FunctionVpcInput | null | undefined): boolean {
  if (!vpc) {
    return false;
  }
  return (
    typeof vpc.vpcId === "string" &&
    vpc.vpcId.trim() === "" &&
    typeof vpc.subnetId === "string" &&
    vpc.subnetId.trim() === "" &&
    cleanString(vpc.securityGroupId) === ""
  );
}

function hasOnlySecurityGroup(vpc: FunctionVpcInput): boolean {
  return (
    cleanString(vpc.securityGroupId) !== "" &&
    vpc.vpcId === undefined &&
    vpc.subnetId === undefined
  );
}

/**
 * Merge MCP network inputs with the current cloud state.
 * Create mode uses the request as-is. Update mode fills a security-group-only
 * patch from the current VPC and converts noVpc into an empty close triple.
 */
export function mergeFunctionNetworkInput(
  input: MergeFunctionNetworkInput,
): MergedFunctionNetworkInput {
  const errors: LocalizedNetworkIssue[] = [];
  const publicNetConfig = input.publicNetConfig ?? undefined;

  if (input.noVpc === true && input.vpc !== undefined && input.vpc !== null) {
    errors.push(
      localizeNetworkIssue({
        code: "FUNCTION_VPC_NO_VPC_CONFLICT",
        field: "noVpc",
      }),
    );
    return { vpc: input.vpc, publicNetConfig, errors };
  }

  if (input.mode === "create") {
    return {
      vpc: input.vpc,
      publicNetConfig,
      errors,
    };
  }

  if (input.noVpc === true) {
    return {
      vpc: { vpcId: "", subnetId: "", securityGroupId: "" },
      publicNetConfig,
      errors,
    };
  }

  if (!input.vpc) {
    return { vpc: input.vpc, publicNetConfig, errors };
  }

  if (isCloseVpcInput(input.vpc)) {
    return {
      vpc: { vpcId: "", subnetId: "", securityGroupId: "" },
      publicNetConfig,
      errors,
    };
  }

  if (hasOnlySecurityGroup(input.vpc)) {
    const currentVpcId = cleanString(input.current?.vpcId);
    const currentSubnetId = cleanString(input.current?.subnetId);
    if (!currentVpcId || !currentSubnetId) {
      errors.push(
        localizeNetworkIssue({
          code: "FUNCTION_VPC_INCOMPLETE",
          field: "vpc.securityGroupId",
        }),
      );
      return { vpc: input.vpc, publicNetConfig, errors };
    }
    return {
      vpc: {
        vpcId: currentVpcId,
        subnetId: currentSubnetId,
        securityGroupId: cleanString(input.vpc.securityGroupId),
      },
      publicNetConfig,
      errors,
    };
  }

  return { vpc: input.vpc, publicNetConfig, errors };
}

function scfUnsupportedIssues(input: MergeFunctionNetworkInput): LocalizedNetworkIssue[] {
  const errors: LocalizedNetworkIssue[] = [];
  if (input.vpc && cleanString(input.vpc.securityGroupId)) {
    const sdkIssues =
      typeof sdk.validateScfNetworkInput === "function"
        ? sdk.validateScfNetworkInput(input.vpc)
        : [{ code: "FUNCTION_VPC_SECURITY_GROUP_UNSUPPORTED" }];
    errors.push(...sdkIssues.map((item) => localizeNetworkIssue(item)));
  }
  if (input.noVpc === true || input.publicNetConfig !== undefined) {
    errors.push(
      localizeNetworkIssue({
        code: "FUNCTION_PUBLIC_NET_UNSUPPORTED_ON_SCF",
        field: input.noVpc === true ? "noVpc" : "publicNetConfig",
      }),
    );
  }
  return errors;
}

/**
 * Resolve network params through manager-node rules and localize every issue.
 */
export function resolveFunctionNetwork(
  input: MergeFunctionNetworkInput,
): ResolvedFunctionNetwork {
  const merged = mergeFunctionNetworkInput(input);
  if (merged.errors.length > 0) {
    return { errors: merged.errors, warnings: [], params: {} };
  }

  if (input.backend === "scf") {
    return {
      errors: scfUnsupportedIssues(input),
      warnings: [],
      params: {},
    };
  }

  if (typeof sdk.validateAndResolveCbfNetwork !== "function") {
    return {
      errors: [
        localizeNetworkIssue({
          code: "FUNCTION_NETWORK_INVALID",
          message: t("functions.network.sdkUnavailable"),
        }),
      ],
      warnings: [],
      params: {},
    };
  }

  const resolved = sdk.validateAndResolveCbfNetwork({
    input: {
      vpc: merged.vpc,
      publicNetConfig: merged.publicNetConfig,
    },
    current: input.current,
    mode: input.mode,
  });

  return {
    errors: resolved.errors.map((item) => localizeNetworkIssue(item)),
    warnings: resolved.warnings.map((item) => localizeNetworkIssue(item)),
    params: toUpdatePascalParams(resolved.params),
  };
}

/** Convert resolved SDK params to the UpdateFunctionConfiguration body. Never emits EipConfig. */
export function toUpdatePascalParams(
  resolvedParams: FunctionNetworkResolveParams | undefined,
): FunctionNetworkResolveParams {
  const params: FunctionNetworkResolveParams = {};
  if (resolvedParams?.VpcConfig) {
    params.VpcConfig = {
      VpcId: resolvedParams.VpcConfig.VpcId ?? "",
      SubnetId: resolvedParams.VpcConfig.SubnetId ?? "",
      SecurityGroupId: resolvedParams.VpcConfig.SecurityGroupId ?? "",
    };
  }
  if (resolvedParams?.PublicNetConfig?.PublicNetStatus) {
    params.PublicNetConfig = {
      PublicNetStatus: resolvedParams.PublicNetConfig.PublicNetStatus,
    };
  }
  return params;
}

export function applyResolvedNetworkToFunc(
  func: Record<string, unknown>,
  resolved: ResolvedFunctionNetwork,
): Record<string, unknown> {
  const next = { ...func };
  if (resolved.params.VpcConfig) {
    next.vpc = {
      vpcId: resolved.params.VpcConfig.VpcId,
      subnetId: resolved.params.VpcConfig.SubnetId,
      securityGroupId: resolved.params.VpcConfig.SecurityGroupId,
    };
  }
  if (resolved.params.PublicNetConfig) {
    next.publicNetConfig = {
      publicNetStatus: resolved.params.PublicNetConfig.PublicNetStatus,
    };
  } else if (isRecord(next.publicNetConfig)) {
    const { eipConfig: _eipConfig, ...rest } = next.publicNetConfig;
    next.publicNetConfig = rest;
  }
  return next;
}

export function collectNetworkWarnings(
  resolved: ResolvedFunctionNetwork,
  options?: { backend?: FunctionBackend },
): string[] {
  const warnings = resolved.warnings.map((item) => item.message);
  if (
    options?.backend === "function_v2" &&
    resolved.params.VpcConfig &&
    resolved.params.VpcConfig.VpcId
  ) {
    warnings.push(t("functions.network.havipConsume"));
  }
  return warnings;
}

export function buildNetworkInvalidEnvelope(
  functionName: string | undefined,
  errors: LocalizedNetworkIssue[],
): FunctionNetworkInvalidEnvelope {
  return {
    success: false,
    errorCode: "FUNCTION_NETWORK_INVALID",
    message: t("functions.network.invalid", { fnName: functionName ?? "" }),
    data: {
      ...(functionName ? { functionName } : {}),
      errors,
    },
  };
}

function readNestedCode(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.code === "string" && value.code) {
    return value.code;
  }
  if (typeof value.Code === "string" && value.Code) {
    return value.Code;
  }
  return undefined;
}

function collectErrorCodes(error: unknown, seen = new Set<unknown>()): string[] {
  if (!error || seen.has(error)) {
    return [];
  }
  seen.add(error);
  const codes: string[] = [];
  const direct = readNestedCode(error);
  if (direct) {
    codes.push(direct);
  }
  if (!isRecord(error)) {
    return codes;
  }
  if (isRecord(error.meta) && typeof error.meta.upstreamCode === "string") {
    codes.push(error.meta.upstreamCode);
  }
  codes.push(...collectErrorCodes(error.original, seen));
  codes.push(...collectErrorCodes(error.cause, seen));
  return codes;
}

export function isHavipQuotaError(error: unknown): boolean {
  return collectErrorCodes(error).includes(HAVIP_QUOTA_CODE);
}

export function resolveHavipQuotaError(
  error: unknown,
  functionName?: string,
): HavipQuotaEnvelope | null {
  if (!isHavipQuotaError(error)) {
    return null;
  }
  return {
    success: false,
    errorCode: "HAVIP_QUOTA_EXCEEDED",
    message: t("functions.network.havipQuotaExceeded"),
    data: {
      ...(functionName ? { functionName } : {}),
      guidance: [
        t("functions.network.havipGuidance.release"),
        t("functions.network.havipGuidance.ticket"),
      ],
      upstreamCode: HAVIP_QUOTA_CODE,
    },
  };
}

function readName(value: unknown, keys: string[]): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

export function buildNetworkConfigSummary(
  detail: unknown,
  backend: FunctionBackend,
): FunctionNetworkConfigSummary {
  const state = extractFunctionNetworkState(detail);
  const vpcConfig = isRecord(detail) ? detail.VpcConfig : undefined;
  const vpcObj = isRecord(vpcConfig) && isRecord(vpcConfig.vpc) ? vpcConfig.vpc : undefined;
  const subnetObj =
    isRecord(vpcConfig) && isRecord(vpcConfig.subnet) ? vpcConfig.subnet : undefined;

  const vpcId = cleanString(state.vpcId) || null;
  const subnetId = cleanString(state.subnetId) || null;
  const securityGroupId =
    backend === "function_v2" ? cleanString(state.securityGroupId) || null : null;
  const publicNetStatus = state.publicNetStatus ?? null;

  const summary: FunctionNetworkConfigSummary = {
    backend,
    vpcId,
    subnetId,
    securityGroupId,
    publicNetStatus,
  };

  const vpcName = readName(vpcObj, ["VpcName", "vpcName"]);
  const subnetName = readName(subnetObj, ["SubnetName", "subnetName"]);
  const cidrBlock = readName(subnetObj, ["CidrBlock", "cidrBlock"]);
  if (vpcName) summary.vpcName = vpcName;
  if (subnetName) summary.subnetName = subnetName;
  if (cidrBlock) summary.cidrBlock = cidrBlock;
  return summary;
}

const NETWORK_ERROR_CODES = new Set([
  ...Object.keys(ISSUE_CODE_MAP),
  ...Object.values(ISSUE_CODE_MAP),
  "FUNCTION_NETWORK_INVALID",
]);

function extractNetworkFailures(error: unknown): LocalizedNetworkIssue[] {
  if (!isRecord(error)) {
    return [];
  }
  const meta = isRecord(error.meta) ? error.meta : undefined;
  const failures = Array.isArray(meta?.failures) ? meta.failures : [];
  const issues = failures
    .filter((item): item is Record<string, unknown> => isRecord(item))
    .map((item) =>
      localizeNetworkIssue({
        code: typeof item.code === "string" ? item.code : "FUNCTION_NETWORK_INVALID",
        message: typeof item.summary === "string" ? item.summary : undefined,
        field: typeof item.field === "string" ? item.field : undefined,
        solution: solutionsOf(item.solution),
      }),
    );
  if (issues.length > 0) {
    return issues;
  }
  const code = typeof error.code === "string" ? error.code : undefined;
  if (code && NETWORK_ERROR_CODES.has(code)) {
    return [
      localizeNetworkIssue({
        code,
        message: typeof error.message === "string" ? error.message : undefined,
        field: typeof meta?.field === "string" ? meta.field : undefined,
        solution: solutionsOf(meta?.solution),
      }),
    ];
  }
  return [];
}

export function isFunctionNetworkError(error: unknown): boolean {
  if (typeof sdk.isNetworkValidationError === "function" && sdk.isNetworkValidationError(error)) {
    return true;
  }
  return extractNetworkFailures(error).length > 0;
}

export function normalizeDeployNetworkError(
  error: unknown,
  functionName?: string,
): FunctionNetworkInvalidEnvelope | HavipQuotaEnvelope | null {
  const havip = resolveHavipQuotaError(error, functionName);
  if (havip) {
    return havip;
  }
  const failures = extractNetworkFailures(error);
  if (failures.length === 0) {
    return null;
  }
  return buildNetworkInvalidEnvelope(functionName, failures);
}

export function localizeDeployCheckIssue(check: {
  id?: string;
  summary?: string;
  remediation?: string;
}): LocalizedNetworkIssue | null {
  if (!check.id || !NETWORK_ERROR_CODES.has(check.id)) {
    return null;
  }
  return localizeNetworkIssue({
    code: check.id,
    message: check.summary,
    solution: check.remediation ? [check.remediation] : undefined,
  });
}
