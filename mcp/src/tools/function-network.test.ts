import { describe, expect, it } from "vitest";
import { runWithInstanceLang } from "../i18n/index.js";
import {
  buildNetworkConfigSummary,
  localizeNetworkIssue,
  mergeFunctionNetworkInput,
  resolveFunctionNetwork,
  resolveHavipQuotaError,
  toUpdatePascalParams,
} from "./function-network.js";

describe("mergeFunctionNetworkInput", () => {
  it("converts noVpc into an empty close triple", () => {
    const merged = mergeFunctionNetworkInput({
      backend: "function_v2",
      mode: "update",
      noVpc: true,
    });
    expect(merged.errors).toEqual([]);
    expect(merged.vpc).toEqual({
      vpcId: "",
      subnetId: "",
      securityGroupId: "",
    });
  });

  it("rejects noVpc together with vpc", () => {
    const merged = mergeFunctionNetworkInput({
      backend: "function_v2",
      mode: "update",
      noVpc: true,
      vpc: { vpcId: "vpc-1", subnetId: "subnet-1", securityGroupId: "sg-1" },
    });
    expect(merged.errors[0]?.code).toBe("FUNCTION_VPC_NO_VPC_CONFLICT");
  });

  it("fills vpcId and subnetId when only securityGroupId is patched", () => {
    const merged = mergeFunctionNetworkInput({
      backend: "function_v2",
      mode: "update",
      current: { vpcId: "vpc-1", subnetId: "subnet-1", securityGroupId: "sg-old" },
      vpc: { securityGroupId: "sg-new" },
    });
    expect(merged.errors).toEqual([]);
    expect(merged.vpc).toEqual({
      vpcId: "vpc-1",
      subnetId: "subnet-1",
      securityGroupId: "sg-new",
    });
  });

  it("rejects a security-group-only patch when the function has no VPC", () => {
    const merged = mergeFunctionNetworkInput({
      backend: "function_v2",
      mode: "update",
      current: {},
      vpc: { securityGroupId: "sg-new" },
    });
    expect(merged.errors[0]?.code).toBe("FUNCTION_VPC_INCOMPLETE");
  });

  it("keeps create inputs unchanged", () => {
    const merged = mergeFunctionNetworkInput({
      backend: "function_v2",
      mode: "create",
      vpc: { vpcId: "vpc-1", subnetId: "subnet-1", securityGroupId: "sg-1" },
      publicNetConfig: { publicNetStatus: "ENABLE" },
    });
    expect(merged.vpc).toEqual({
      vpcId: "vpc-1",
      subnetId: "subnet-1",
      securityGroupId: "sg-1",
    });
    expect(merged.publicNetConfig).toEqual({ publicNetStatus: "ENABLE" });
  });
});

describe("resolveFunctionNetwork", () => {
  it("requires a security group for function_v2 VPC", () => {
    const resolved = resolveFunctionNetwork({
      backend: "function_v2",
      mode: "create",
      vpc: { vpcId: "vpc-1", subnetId: "subnet-1" },
    });
    expect(resolved.errors[0]?.code).toBe("FUNCTION_VPC_SECURITY_GROUP_REQUIRED");
    expect(resolved.errors[0]?.message).toContain("function_v2");
    expect(resolved.errors[0]?.message).not.toMatch(/\bcbf\b/i);
  });

  it("rejects incomplete VPC input", () => {
    const resolved = resolveFunctionNetwork({
      backend: "function_v2",
      mode: "create",
      vpc: { vpcId: "vpc-1" },
    });
    expect(resolved.errors[0]?.code).toBe("FUNCTION_VPC_INCOMPLETE");
  });

  it("rejects disabling public access without a complete VPC", () => {
    const resolved = resolveFunctionNetwork({
      backend: "function_v2",
      mode: "create",
      publicNetConfig: { publicNetStatus: "DISABLE" },
    });
    expect(resolved.errors[0]?.code).toBe("FUNCTION_PUBLIC_NET_REQUIRES_VPC");
  });

  it("warns and strips EIP configuration", () => {
    const resolved = resolveFunctionNetwork({
      backend: "function_v2",
      mode: "create",
      vpc: { vpcId: "vpc-1", subnetId: "subnet-1", securityGroupId: "sg-1" },
      publicNetConfig: {
        publicNetStatus: "ENABLE",
        eipConfig: { eipStatus: "ENABLE" },
      },
    });
    expect(resolved.errors).toEqual([]);
    expect(resolved.warnings.some((item) => item.code === "FUNCTION_EIP_UNSUPPORTED")).toBe(
      true,
    );
    expect(resolved.params).not.toHaveProperty("EipConfig");
    expect(JSON.stringify(resolved.params)).not.toContain("Eip");
  });

  it("warns when closing VPC forces public access on", () => {
    const resolved = resolveFunctionNetwork({
      backend: "function_v2",
      mode: "update",
      current: {
        vpcId: "vpc-1",
        subnetId: "subnet-1",
        securityGroupId: "sg-1",
        publicNetStatus: "DISABLE",
      },
      noVpc: true,
    });
    expect(resolved.errors).toEqual([]);
    expect(resolved.params.VpcConfig).toEqual({
      VpcId: "",
      SubnetId: "",
      SecurityGroupId: "",
    });
    expect(resolved.params.PublicNetConfig).toEqual({ PublicNetStatus: "ENABLE" });
    expect(
      resolved.warnings.some(
        (item) => item.code === "FUNCTION_CLOSE_VPC_ENABLES_PUBLIC_NET",
      ),
    ).toBe(true);
  });

  it("rejects SCF security groups, publicNetConfig, and noVpc", () => {
    expect(
      resolveFunctionNetwork({
        backend: "scf",
        mode: "create",
        vpc: { vpcId: "vpc-1", subnetId: "subnet-1", securityGroupId: "sg-1" },
      }).errors[0]?.code,
    ).toBe("FUNCTION_VPC_SECURITY_GROUP_UNSUPPORTED");

    expect(
      resolveFunctionNetwork({
        backend: "scf",
        mode: "update",
        publicNetConfig: { publicNetStatus: "DISABLE" },
      }).errors[0]?.code,
    ).toBe("FUNCTION_PUBLIC_NET_UNSUPPORTED_ON_SCF");

    expect(
      resolveFunctionNetwork({
        backend: "scf",
        mode: "update",
        noVpc: true,
      }).errors[0]?.code,
    ).toBe("FUNCTION_PUBLIC_NET_UNSUPPORTED_ON_SCF");
  });

  it("localizes issue codes in English", () => {
    const localized = runWithInstanceLang("en", () =>
      localizeNetworkIssue({ code: "CBF_VPC_SECURITY_GROUP_REQUIRED" }),
    );
    expect(localized.code).toBe("FUNCTION_VPC_SECURITY_GROUP_REQUIRED");
    expect(localized.message).toContain("function_v2");
    expect(localized.message).not.toMatch(/\bcbf\b/i);
  });
});

describe("toUpdatePascalParams", () => {
  it("never emits EipConfig", () => {
    expect(
      toUpdatePascalParams({
        VpcConfig: { VpcId: "vpc-1", SubnetId: "subnet-1", SecurityGroupId: "sg-1" },
        PublicNetConfig: { PublicNetStatus: "ENABLE" },
      }),
    ).toEqual({
      VpcConfig: { VpcId: "vpc-1", SubnetId: "subnet-1", SecurityGroupId: "sg-1" },
      PublicNetConfig: { PublicNetStatus: "ENABLE" },
    });
  });
});

describe("resolveHavipQuotaError", () => {
  it("detects HAVIP quota errors from code, meta.upstreamCode, and original.code", () => {
    expect(resolveHavipQuotaError({ code: "ResourceInsufficient.HAVIPQuota" })?.errorCode).toBe(
      "HAVIP_QUOTA_EXCEEDED",
    );
    expect(
      resolveHavipQuotaError({ meta: { upstreamCode: "ResourceInsufficient.HAVIPQuota" } })
        ?.errorCode,
    ).toBe("HAVIP_QUOTA_EXCEEDED");
    expect(
      resolveHavipQuotaError({ original: { code: "ResourceInsufficient.HAVIPQuota" } })
        ?.errorCode,
    ).toBe("HAVIP_QUOTA_EXCEEDED");
    expect(resolveHavipQuotaError({ code: "Other" })).toBeNull();
  });
});

describe("buildNetworkConfigSummary", () => {
  it("returns null network fields when VPC is absent", () => {
    expect(buildNetworkConfigSummary({ VpcConfig: {} }, "function_v2")).toEqual({
      backend: "function_v2",
      vpcId: null,
      subnetId: null,
      securityGroupId: null,
      publicNetStatus: null,
    });
  });

  it("reads raw VPC fields and display names", () => {
    expect(
      buildNetworkConfigSummary(
        {
          VpcConfig: {
            VpcId: "vpc-1",
            SubnetId: "subnet-1",
            SecurityGroupId: "sg-1",
            vpc: { VpcName: "e2e-vpc" },
            subnet: { SubnetName: "e2e-subnet", CidrBlock: "10.0.0.0/16" },
          },
          PublicNetConfig: { PublicNetStatus: "ENABLE" },
        },
        "function_v2",
      ),
    ).toEqual({
      backend: "function_v2",
      vpcId: "vpc-1",
      subnetId: "subnet-1",
      securityGroupId: "sg-1",
      publicNetStatus: "ENABLE",
      vpcName: "e2e-vpc",
      subnetName: "e2e-subnet",
      cidrBlock: "10.0.0.0/16",
    });
  });

  it("always reports SCF securityGroupId as null", () => {
    expect(
      buildNetworkConfigSummary(
        {
          VpcConfig: {
            VpcId: "vpc-1",
            SubnetId: "subnet-1",
            SecurityGroupId: "sg-1",
          },
        },
        "scf",
      ).securityGroupId,
    ).toBeNull();
  });
});
