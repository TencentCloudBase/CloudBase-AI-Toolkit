import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerGatewayTools } from "./gateway.js";
import { t, type MessageKey } from "../i18n/index.js";
import type { ExtendedMcpServer } from "../server.js";

const {
  mockDescribeHttpServiceRoute,
  mockCreateHttpServiceRoute,
  mockModifyHttpServiceRoute,
  mockDeleteHttpServiceRoute,
  mockBindCustomDomain,
  mockDeleteCustomDomain,
  mockVerifyHttpServiceRoute,
  mockDescribeCertificates,
  mockPurgeHttpServiceCache,
  mockDescribeCachePurgeTask,
  mockGetCloudBaseManager,
  mockLogCloudBaseResult,
  mockGetEnvId,
  mockCommonServiceCall,
  mockSwitchAuth,
} = vi.hoisted(() => ({
  mockDescribeHttpServiceRoute: vi.fn(),
  mockCreateHttpServiceRoute: vi.fn(),
  mockModifyHttpServiceRoute: vi.fn(),
  mockDeleteHttpServiceRoute: vi.fn(),
  mockBindCustomDomain: vi.fn(),
  mockDeleteCustomDomain: vi.fn(),
  mockVerifyHttpServiceRoute: vi.fn(),
  mockDescribeCertificates: vi.fn(),
  mockPurgeHttpServiceCache: vi.fn(),
  mockDescribeCachePurgeTask: vi.fn(),
  mockGetCloudBaseManager: vi.fn(),
  mockLogCloudBaseResult: vi.fn(),
  mockGetEnvId: vi.fn(),
  mockCommonServiceCall: vi.fn(),
  mockSwitchAuth: vi.fn(),
}));

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  logCloudBaseResult: mockLogCloudBaseResult,
  getEnvId: mockGetEnvId,
}));

function createMockServer() {
  const tools: Record<
    string,
    {
      meta: any;
      handler: (args: any) => Promise<any>;
    }
  > = {};

  const server: ExtendedMcpServer = {
    cloudBaseOptions: { envId: "env-test", region: "ap-guangzhou" },
    logger: vi.fn(),
    registerTool: vi.fn(
      (name: string, meta: any, handler: (args: any) => Promise<any>) => {
        tools[name] = { meta, handler };
      },
    ),
  } as unknown as ExtendedMcpServer;

  registerGatewayTools(server);

  return {
    server,
    tools,
  };
}

describe("gateway tools", () => {
  let tools: ReturnType<typeof createMockServer>["tools"];

  beforeEach(() => {
    vi.clearAllMocks();

    mockGetEnvId.mockResolvedValue("env-test");
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 1,
      Domains: [
        {
          Domain: "env-test.service.tcloudbase.com",
          DomainType: "HTTPSERVICE",
          IsDefault: true,
          Enable: true,
          Status: "SUCCESS",
          Routes: [
            {
              RouteId: "route-1",
              Path: "/api/hello",
              UpstreamResourceType: "WEB_SCF",
              UpstreamResourceName: "helloFn",
              EnableAuth: false,
            },
          ],
        },
        {
          Domain: "api.example.com",
          DomainType: "CUSTOM",
          AccessType: "CDN",
          IsDefault: false,
          Enable: true,
          Status: "SUCCESS",
          CertId: "cert-1",
          Routes: [],
        },
      ],
      RequestId: "req-route-list",
    });
    mockCreateHttpServiceRoute.mockResolvedValue({
      RequestId: "req-route-create",
    });
    mockModifyHttpServiceRoute.mockResolvedValue({
      RequestId: "req-route-update",
    });
    mockDeleteHttpServiceRoute.mockResolvedValue({
      RequestId: "req-route-delete",
    });
    mockBindCustomDomain.mockResolvedValue({
      RequestId: "req-domain-bind",
    });
    mockDeleteCustomDomain.mockResolvedValue({
      RequestId: "req-domain-delete",
    });
    mockVerifyHttpServiceRoute.mockResolvedValue({
      Passed: true,
      RequestId: "req-verify-pass",
    });
    mockDescribeCertificates.mockResolvedValue({
      Certificates: [],
    });
    mockCommonServiceCall.mockResolvedValue({
      EnableService: true,
      EnableAuth: false,
    });
    mockSwitchAuth.mockResolvedValue({
      RequestId: "req-switch-auth",
    });
    mockPurgeHttpServiceCache.mockResolvedValue({
      CacheType: "CDN",
      TaskId: "task-1",
      RequestId: "req-purge",
    });
    mockDescribeCachePurgeTask.mockResolvedValue({
      Tasks: [
        {
          TaskId: "task-1",
          CacheType: "CDN",
          Status: "SUCCESS",
          PurgeType: "PURGE_URL",
          Method: "INVALIDATE",
          Targets: ["https://api.example.com/static/a.js"],
          CreateTime: "2026-10-21T10:00:00+08:00",
          UpdateTime: "2026-10-21T10:01:00+08:00",
        },
      ],
      TotalCount: 1,
      RequestId: "req-purge-task",
    });
    mockGetCloudBaseManager.mockResolvedValue({
      env: {
        describeHttpServiceRoute: mockDescribeHttpServiceRoute,
        createHttpServiceRoute: mockCreateHttpServiceRoute,
        modifyHttpServiceRoute: mockModifyHttpServiceRoute,
        deleteHttpServiceRoute: mockDeleteHttpServiceRoute,
        bindCustomDomain: mockBindCustomDomain,
        deleteCustomDomain: mockDeleteCustomDomain,
        verifyHttpServiceRoute: mockVerifyHttpServiceRoute,
        describeCertificates: mockDescribeCertificates,
        purgeHttpServiceCache: mockPurgeHttpServiceCache,
        describeHttpServiceCachePurgeTask: mockDescribeCachePurgeTask,
      },
      commonService: vi.fn(() => ({
        call: mockCommonServiceCall,
      })),
      access: {
        switchAuth: mockSwitchAuth,
      },
    });

    ({ tools } = createMockServer());
  });

  it("schema should expose Domain/Route actions only", () => {
    const queryActions = tools.queryGateway.meta.inputSchema.action.options;
    const manageActions = tools.manageGateway.meta.inputSchema.action.options;
    const schema = tools.manageGateway.meta.inputSchema;

    expect(queryActions).toEqual([
      "listRoutes",
      "getRoute",
      "listCustomDomains",
      "getPrivilege",
      "cachePurgeTask",
      "getSecurity",
    ]);
    expect(manageActions).toEqual([
      "createRoute",
      "updateRoute",
      "deleteRoute",
      "enableRoute",
      "disableRoute",
      "bindCustomDomain",
      "deleteCustomDomain",
      "enableService",
      "authSwitch",
      "purgeCache",
      "setSecurity",
    ]);
    expect(schema.targetType).toBeUndefined();
    expect(schema.type).toBeUndefined();
    expect(schema.upstreamResourceType.unwrap().options).toEqual([
      "SCF",
      "WEB_SCF",
      "CBR",
      "STATIC_STORE",
      "LH",
      "STORAGE",
    ]);
    expect(schema.enableSafeDomain).toBeDefined();
    expect(schema.pathRewrite).toBeDefined();
    expect(schema.qpsPolicy).toBeDefined();
    expect(schema.extension).toBeDefined();
    expect(schema.domainExtension).toBeDefined();
    const domainExtensionShape = schema.domainExtension.unwrap().shape;
    expect(domainExtensionShape.security).toBeUndefined();
    const securityRuleShape = schema.rules.unwrap().element.shape;
    expect(securityRuleShape.ruleType.unwrap().options).toEqual([
      "BASIC",
      "PRECISE",
    ]);
    expect(securityRuleShape.action.unwrap().options).toEqual([
      "DENY",
      "OBSERVE",
      "ALLOW",
    ]);
    expect(schema.ruleType.unwrap().options).toEqual([
      "BASIC",
      "PRECISE",
    ]);
    const securityConditionShape =
      securityRuleShape.conditions.unwrap().element.shape;
    expect(securityConditionShape.target.unwrap().options).toEqual([
      "URL_PATH",
      "FULL_URI",
      "METHOD",
      "HOST",
      "CLIENT_IP",
      "REFERER",
      "UA",
    ]);
    expect(securityConditionShape.matchType.unwrap().options).toEqual([
      "EQ",
      "NE",
      "WILDCARD_MATCH",
      "WILDCARD_NOT_MATCH",
      "EMPTY",
      "NOT_EMPTY",
      "EXISTS",
      "NOT_EXISTS",
    ]);
    expect(schema.protocol.unwrap().options).toEqual([
      "HTTP",
      "HTTPS",
      "HTTP_AND_HTTPS",
      "HTTP_TO_HTTPS",
      "HTTPS_TO_HTTP",
    ]);
    expect(schema.cacheType.unwrap().options).toEqual(["CDN", "EO"]);
    expect(schema.purgeType.unwrap().options).toEqual([
      "PURGE_URL",
      "PURGE_PREFIX",
      "PURGE_HOST",
    ]);
    expect(tools.queryGateway.meta.inputSchema.targetType).toBeUndefined();
    expect(
      tools.queryGateway.meta.inputSchema.ruleType.unwrap().options,
    ).toEqual(["BASIC", "PRECISE"]);
  });

  it("manageGateway schema should cover function / CloudRun / static hosting upstreams", () => {
    const schema = tools.manageGateway.meta.inputSchema;
    const description = t(tools.manageGateway.meta.description as MessageKey);

    expect(description).toContain("createRoute");
    expect(description).toContain("WEB_SCF");
    expect(description).toContain("CBR");
    expect(description).toContain("STATIC_STORE");
    expect(description).toContain("云托管");
    expect(description).toContain("静态托管");
    expect(description).not.toContain('type="HTTP"');
    expect(description).not.toContain("targetType");
    const actionText = t(schema.action.description as MessageKey);
    const targetNameText = t(schema.targetName.description as MessageKey);
    const upstreamTypeText = t(
      schema.upstreamResourceType.description as MessageKey,
    );
    const transmissionText = t(
      schema.enablePathTransmission.description as MessageKey,
    );
    const routeText = t(schema.route.description as MessageKey);
    const domainText = t(schema.domain.description as MessageKey);
    const certificateIdText = t(schema.certificateId.description as MessageKey);

    expect(actionText).toContain("createRoute");
    expect(targetNameText).toContain("云函数");
    expect(targetNameText).toContain("云托管");
    expect(targetNameText).toContain("静态托管");
    expect(t(schema.path.description as MessageKey)).toContain("/api/hello");
    // Upstream type values live in the enum; the tool description explains each one.
    expect(schema.upstreamResourceType.unwrap().options).toEqual(
      expect.arrayContaining(["WEB_SCF", "CBR", "STATIC_STORE"]),
    );
    expect(schema.accessType.unwrap().options).toEqual([
      "DIRECT",
      "CDN",
      "CUSTOM",
      "EO",
      "NONE",
    ]);
    expect(upstreamTypeText).toContain("queryStorage");
    expect(t(schema.auth.description as MessageKey)).toContain("通常 false");
    expect(transmissionText).toContain("CBR");
    expect(transmissionText).toContain("STATIC_STORE");
    expect(routeText).toContain("CBR");
    expect(routeText).toContain("STATIC_STORE");
    expect(routeText).toContain("staticstore");
    expect(description).toContain("listCustomDomains");
    expect(description).toContain("certificateId");
    expect(description).toContain("HTTPSERVICE");
    expect(description).toContain("tcloudbaseapp.com");
    expect(description).toContain("listRoutes");
    expect(description).toContain("不是 STATIC_STORE 上游绑定");
    expect(description).toContain("已有自定义域名");
    expect(domainText).toContain("无需证书");
    expect(domainText).toContain("HTTPSERVICE");
    expect(domainText).toContain("listRoutes");
    expect(description).toContain("VerifyHTTPServiceRoute");
    expect(certificateIdText).toContain("createRoute");
    expect(certificateIdText).toContain("describeCertificates");
  });

  it("manageGateway(action=createRoute) should require upstreamResourceType", async () => {
    const result = await tools.manageGateway.handler({
      action: "createRoute",
      targetName: "my-service",
      path: "/api",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("upstreamResourceType");
    expect(payload.message).toContain("CBR");
    expect(payload.message).toContain("STATIC_STORE");
    expect(mockCreateHttpServiceRoute).not.toHaveBeenCalled();
  });

  it("manageGateway(action=createRoute) should accept STATIC_STORE upstream", async () => {
    const result = await tools.manageGateway.handler({
      action: "createRoute",
      domain: "api.example.com",
      route: {
        path: "/app",
        serviceName: "staticstore",
        upstreamResourceType: "STATIC_STORE",
        enablePathTransmission: false,
      },
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        Routes: [
          {
            Path: "/app",
            UpstreamResourceType: "STATIC_STORE",
            UpstreamResourceName: "staticstore",
            EnableAuth: undefined,
            EnablePathTransmission: false,
          },
        ],
      },
    });
    expect(payload.success).toBe(true);
    expect(payload.data.upstreamResourceType).toBe("STATIC_STORE");
  });

  it("manageGateway(action=createRoute) should create WEB_SCF route on default domain", async () => {
    const result = await tools.manageGateway.handler({
      action: "createRoute",
      targetName: "helloFn",
      path: "api/hello",
      upstreamResourceType: "WEB_SCF",
      auth: false,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeHttpServiceRoute).toHaveBeenCalled();
    expect(mockCreateHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "env-test.service.tcloudbase.com",
        Routes: [
          {
            Path: "/api/hello",
            UpstreamResourceType: "WEB_SCF",
            UpstreamResourceName: "helloFn",
            EnableAuth: false,
          },
        ],
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "createRoute",
        model: "httpServiceRoute",
        domain: "env-test.service.tcloudbase.com",
        path: "/api/hello",
        upstreamResourceType: "WEB_SCF",
        upstreamResourceName: "helloFn",
      },
      nextActions: [
        expect.objectContaining({
          tool: "queryGateway",
          action: "getRoute",
        }),
        expect.objectContaining({
          tool: "queryPermissions",
          action: "getResourcePermission",
        }),
        expect.objectContaining({
          tool: "managePermissions",
          action: "updateResourcePermission",
        }),
      ],
    });
    expect(payload.message).toContain("数秒到约 30 秒");
    expect(payload.message).toContain("勿盲等 60 秒以上");
  });

  it("manageGateway(action=createRoute) should create SCF route with default path", async () => {
    const result = await tools.manageGateway.handler({
      action: "createRoute",
      targetName: "helloFn",
      upstreamResourceType: "SCF",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "env-test.service.tcloudbase.com",
        Routes: [
          {
            Path: "/helloFn",
            UpstreamResourceType: "SCF",
            UpstreamResourceName: "helloFn",
            EnableAuth: undefined,
          },
        ],
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        path: "/helloFn",
        upstreamResourceType: "SCF",
      },
    });
  });

  it("manageGateway(action=createRoute) should not use OriginDomain as public domain", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 0,
      Domains: [],
      RequestId: "req-empty",
    });

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      targetName: "helloFn",
      upstreamResourceType: "WEB_SCF",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateHttpServiceRoute).not.toHaveBeenCalled();
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("默认 HTTP 访问域名未就绪");
    expect(payload.message).toContain("HTTPSERVICE");
    expect(payload.message).not.toContain("origin.service.tcloudbase.com");
  });

  it("manageGateway(action=createRoute) should prefer the HTTPSERVICE default domain over the static hosting one", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "env-test.tcbaccess-in.tencentcloudbase.com",
      TotalCount: 2,
      Domains: [
        {
          Domain: "env-test-1251119057.tcloudbaseapp.com",
          DomainType: "STATIC_STORE",
          IsDefault: true,
          Enable: true,
          Status: "SUCCESS",
          Routes: [
            {
              Path: "/",
              UpstreamResourceType: "STATIC_STORE",
              UpstreamResourceName: "staticstore",
            },
          ],
        },
        {
          Domain: "env-test-1251119057.ap-shanghai.app.tcloudbase.com",
          DomainType: "HTTPSERVICE",
          IsDefault: true,
          Enable: true,
          Status: "SUCCESS",
        },
      ],
      RequestId: "req-multi-default",
    });

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      targetName: "activity_api",
      path: "/api",
      upstreamResourceType: "WEB_SCF",
      auth: false,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeHttpServiceRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        EnvId: "env-test",
        Filters: [
          {
            Name: "DomainType",
            Values: ["HTTPSERVICE"],
          },
        ],
      }),
    );
    expect(mockCreateHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "env-test-1251119057.ap-shanghai.app.tcloudbase.com",
        Routes: [
          {
            Path: "/api",
            UpstreamResourceType: "WEB_SCF",
            UpstreamResourceName: "activity_api",
            EnableAuth: false,
          },
        ],
      },
    });
    expect(payload.data.domain).toBe(
      "env-test-1251119057.ap-shanghai.app.tcloudbase.com",
    );
    expect(payload.data.accessUrl).toBe(
      "https://env-test-1251119057.ap-shanghai.app.tcloudbase.com/api",
    );
  });

  it("manageGateway(action=createRoute) normalizes lowercase success domain status", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "env-test.tcbaccess-in.tencentcloudbase.com",
      TotalCount: 1,
      Domains: [
        {
          Domain: "env-test-1251119057.ap-shanghai.app.tcloudbase.com",
          DomainType: "HTTPSERVICE",
          IsDefault: true,
          Enable: true,
          Status: "success",
        },
      ],
      RequestId: "req-lowercase-success",
    });

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      targetName: "helloFn",
      path: "/hello",
      upstreamResourceType: "WEB_SCF",
      auth: false,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateHttpServiceRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        Domain: expect.objectContaining({
          Domain: "env-test-1251119057.ap-shanghai.app.tcloudbase.com",
        }),
      }),
    );
    expect(payload.success).toBe(true);
  });

  it("manageGateway(action=createRoute) should reject static hosting default domain when HTTPSERVICE is missing", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      TotalCount: 1,
      Domains: [
        {
          Domain: "env-test-1251119057.tcloudbaseapp.com",
          DomainType: "STATIC_STORE",
          IsDefault: true,
          Enable: true,
          Status: "SUCCESS",
          Routes: [],
        },
      ],
      RequestId: "req-static-only",
    });

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      targetName: "activity_api",
      path: "/api",
      upstreamResourceType: "WEB_SCF",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateHttpServiceRoute).not.toHaveBeenCalled();
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("HTTPSERVICE");
    expect(payload.message).toContain("tcloudbaseapp.com");
  });

  it("manageGateway(action=updateRoute) should modify route auth", async () => {
    const result = await tools.manageGateway.handler({
      action: "updateRoute",
      domain: "api.example.com",
      targetName: "helloFn",
      path: "/api/hello",
      upstreamResourceType: "WEB_SCF",
      auth: true,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        Routes: [
          {
            Path: "/api/hello",
            UpstreamResourceType: "WEB_SCF",
            UpstreamResourceName: "helloFn",
            EnableAuth: true,
          },
        ],
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "updateRoute",
        domain: "api.example.com",
        auth: true,
      },
    });
  });

  it("manageGateway(action=updateRoute) should pass Route.Enable=false and omit reachable accessUrl", async () => {
    const result = await tools.manageGateway.handler({
      action: "updateRoute",
      domain: "static.example.com",
      targetName: "staticstore",
      path: "/",
      upstreamResourceType: "STATIC_STORE",
      enable: false,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "static.example.com",
        Routes: [
          {
            Path: "/",
            UpstreamResourceType: "STATIC_STORE",
            UpstreamResourceName: "staticstore",
            EnableAuth: undefined,
            Enable: false,
          },
        ],
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "updateRoute",
        enable: false,
        accessUrlReachable: false,
        routeDisabled: true,
      },
    });
    expect(payload.data.accessUrl).toBeUndefined();
    expect(payload.message).toContain("Enable=false");
  });

  it("manageGateway(action=disableRoute) should lookup existing route and set Enable=false", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValueOnce({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 1,
      Domains: [
        {
          Domain: "env-test-appid.tcloudbaseapp.com",
          DomainType: "STATIC_STORE",
          IsDefault: true,
          Enable: true,
          Status: "SUCCESS",
          Routes: [
            {
              RouteId: "route-static",
              Path: "/",
              UpstreamResourceType: "STATIC_STORE",
              UpstreamResourceName: "staticstore",
              EnableAuth: false,
              Enable: true,
            },
          ],
        },
      ],
      RequestId: "req-static-list",
    });

    const result = await tools.manageGateway.handler({
      action: "disableRoute",
      domain: "env-test-appid.tcloudbaseapp.com",
      path: "/",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeHttpServiceRoute).toHaveBeenCalled();
    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "env-test-appid.tcloudbaseapp.com",
        Routes: [
          {
            Path: "/",
            UpstreamResourceType: "STATIC_STORE",
            UpstreamResourceName: "staticstore",
            Enable: false,
            EnableAuth: false,
          },
        ],
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "disableRoute",
        enable: false,
        domain: "env-test-appid.tcloudbaseapp.com",
        path: "/",
        upstreamResourceType: "STATIC_STORE",
      },
    });
    expect(payload.message).toContain("禁用");
    expect(payload.message).toContain("ModifyHTTPServiceRoute");
  });

  it("manageGateway(action=enableRoute) should set Enable=true on matched route", async () => {
    const result = await tools.manageGateway.handler({
      action: "enableRoute",
      path: "/api/hello",
      targetName: "helloFn",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "env-test.service.tcloudbase.com",
        Routes: [
          {
            Path: "/api/hello",
            UpstreamResourceType: "WEB_SCF",
            UpstreamResourceName: "helloFn",
            Enable: true,
            EnableAuth: false,
          },
        ],
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "enableRoute",
        enable: true,
        path: "/api/hello",
      },
    });
  });

  it("manageGateway(action=disableRoute) should fail when path is missing", async () => {
    const result = await tools.manageGateway.handler({
      action: "disableRoute",
      domain: "env-test-appid.tcloudbaseapp.com",
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("path");
    expect(mockModifyHttpServiceRoute).not.toHaveBeenCalled();
  });

  it("manageGateway schema should document enableRoute/disableRoute", async () => {
    const schema = tools.manageGateway.meta.inputSchema;
    const description = t(tools.manageGateway.meta.description as MessageKey);

    expect(description).toContain("enableRoute");
    expect(description).toContain("disableRoute");
    expect(description).toContain("ModifyHTTPServiceRoute");
    expect(description).toContain("tcloudbaseapp.com");
    expect(t(schema.action.description as MessageKey)).toContain("disableRoute");
    expect(t(schema.route.description as MessageKey)).toContain("enable:false");
    expect(t(schema.enable.description as MessageKey)).toContain(
      "Routes[].Enable",
    );
    expect(schema.action.options).toContain("enableRoute");
    expect(schema.action.options).toContain("disableRoute");
  });

  it("manageGateway(action=createRoute) should pass EnablePathTransmission when enabled", async () => {
    const result = await tools.manageGateway.handler({
      action: "createRoute",
      targetName: "helloFn",
      path: "/api",
      upstreamResourceType: "WEB_SCF",
      auth: false,
      enablePathTransmission: true,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "env-test.service.tcloudbase.com",
        Routes: [
          {
            Path: "/api",
            UpstreamResourceType: "WEB_SCF",
            UpstreamResourceName: "helloFn",
            EnableAuth: false,
            EnablePathTransmission: true,
          },
        ],
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        path: "/api",
        enablePathTransmission: true,
      },
    });
    expect(payload.message).toContain("已开启路径透传");
  });

  it("manageGateway(action=updateRoute) should prefer route.enablePathTransmission", async () => {
    const result = await tools.manageGateway.handler({
      action: "updateRoute",
      domain: "api.example.com",
      targetName: "helloFn",
      path: "/api",
      upstreamResourceType: "SCF",
      enablePathTransmission: false,
      route: {
        path: "/api",
        serviceName: "helloFn",
        upstreamResourceType: "WEB_SCF",
        enablePathTransmission: true,
      },
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        Routes: [
          {
            Path: "/api",
            UpstreamResourceType: "WEB_SCF",
            UpstreamResourceName: "helloFn",
            EnableAuth: undefined,
            EnablePathTransmission: true,
          },
        ],
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        enablePathTransmission: true,
      },
    });
    expect(payload.message).toContain("路径透传=开启");
  });

  it("manageGateway schema should explain path transmission impact", () => {
    const schema = tools.manageGateway.meta.inputSchema as Record<string, any>;
    const transmissionText = t(
      schema.enablePathTransmission.description as MessageKey,
    );
    expect(transmissionText).toContain("路径透传");
    expect(transmissionText).toContain("/api/users");
    expect(transmissionText).toContain("false");
    expect(transmissionText).toContain("true");
  });

  it("manageGateway(action=deleteRoute) should delete by domain and path", async () => {
    const result = await tools.manageGateway.handler({
      action: "deleteRoute",
      domain: "env-test.service.tcloudbase.com",
      path: "/api/hello",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockDeleteHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: "env-test.service.tcloudbase.com",
      Paths: ["/api/hello"],
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "deleteRoute",
        domain: "env-test.service.tcloudbase.com",
        path: "/api/hello",
      },
    });
  });

  it("queryGateway(action=getRoute) should return urls for matching function", async () => {
    const result = await tools.queryGateway.handler({
      action: "getRoute",
      targetName: "helloFn",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Limit: 1000,
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "getRoute",
        targetName: "helloFn",
        total: 1,
        urls: ["https://env-test.service.tcloudbase.com/api/hello"],
        route: expect.objectContaining({
          UpstreamResourceName: "helloFn",
          UpstreamResourceType: "WEB_SCF",
        }),
      },
      nextActions: [
        expect.objectContaining({
          tool: "manageGateway",
          action: "createRoute",
        }),
      ],
    });
  });

  it("queryGateway(action=listRoutes) should list gateway routes", async () => {
    const result = await tools.queryGateway.handler({
      action: "listRoutes",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "listRoutes",
        routes: [expect.objectContaining({ RouteId: "route-1" })],
        total: 1,
      },
    });
  });

  it("queryGateway(action=listCustomDomains) should exclude default domain", async () => {
    const result = await tools.queryGateway.handler({
      action: "listCustomDomains",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "listCustomDomains",
        total: 1,
        domains: [expect.objectContaining({ Domain: "api.example.com" })],
      },
    });
  });

  it("manageGateway(action=createRoute) should accept top-level CBR upstreamResourceType", async () => {
    const result = await tools.manageGateway.handler({
      action: "createRoute",
      domain: "api.example.com",
      path: "/api/run",
      targetName: "my-service",
      upstreamResourceType: "CBR",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockCreateHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        Routes: [
          {
            Path: "/api/run",
            UpstreamResourceType: "CBR",
            UpstreamResourceName: "my-service",
            EnableAuth: undefined,
          },
        ],
      },
    });
    expect(payload.success).toBe(true);
  });

  it("manageGateway(action=bindCustomDomain) should bind custom domain", async () => {
    const result = await tools.manageGateway.handler({
      action: "bindCustomDomain",
      domain: "api.example.com",
      certificateId: "cert-1",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockVerifyHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: expect.objectContaining({
        Domain: "api.example.com",
        CertId: "cert-1",
        AccessType: "DIRECT",
      }),
    });
    expect(mockBindCustomDomain).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        CertId: "cert-1",
        AccessType: "DIRECT",
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "bindCustomDomain",
        domain: "api.example.com",
        accessType: "DIRECT",
      },
    });
  });

  it("manageGateway(action=bindCustomDomain) should inherit wildcard domain without certificate or protocol", async () => {
    const result = await tools.manageGateway.handler({
      action: "bindCustomDomain",
      domain: "api.example.com",
      accessType: "NONE",
      certificateId: "cert-should-be-ignored",
      protocol: "HTTP_TO_HTTPS",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeCertificates).not.toHaveBeenCalled();
    expect(mockVerifyHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        CertId: "",
        AccessType: "NONE",
        Enable: true,
      },
    });
    expect(mockCreateHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        CertId: "",
        AccessType: "NONE",
      },
    });
    expect(mockBindCustomDomain).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "bindCustomDomain",
        accessType: "NONE",
        certificateId: "",
      },
    });
  });

  it("manageGateway(action=bindCustomDomain) should reject customCname for NONE access", async () => {
    const result = await tools.manageGateway.handler({
      action: "bindCustomDomain",
      domain: "api.example.com",
      accessType: "NONE",
      customCname: "origin.example.com",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("customCname");
    expect(mockBindCustomDomain).not.toHaveBeenCalled();
  });

  it("manageGateway(action=bindCustomDomain) should fail on ownership verify without binding", async () => {
    mockVerifyHttpServiceRoute.mockResolvedValue({
      Passed: false,
      RequestId: "req-verify-fail",
      Ownership: {
        Status: "FAIL",
        Code: "OWNERSHIP_FAILED",
        Message: "domain ownership not verified",
        OwnershipVerification: {
          DnsVerification: [
            {
              Subdomain: "_cloudbase-challenge.api.example.com",
              RecordType: "TXT",
              RecordValue: "verify-token-abc",
            },
          ],
        },
      },
      Cert: { Status: "SKIPPED" },
      Quota: { Status: "PASS" },
    });

    const result = await tools.manageGateway.handler({
      action: "bindCustomDomain",
      domain: "api.example.com",
      certificateId: "cert-1",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("预检未通过");
    expect(payload.data.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "ownership",
          status: "FAIL",
          code: "OWNERSHIP_FAILED",
          dnsRecords: [
            {
              subdomain: "_cloudbase-challenge.api.example.com",
              recordType: "TXT",
              recordValue: "verify-token-abc",
            },
          ],
        }),
      ]),
    );
    expect(mockBindCustomDomain).not.toHaveBeenCalled();
    expect(mockDescribeCertificates).not.toHaveBeenCalled();
  });

  it("manageGateway(action=bindCustomDomain) should auto-select single certificate when certificateId omitted", async () => {
    mockDescribeCertificates.mockResolvedValue({
      Certificates: [
        {
          CertificateId: "cert-auto-1",
          Domain: "api.example.com",
          CertEndTime: "2027-01-01",
        },
      ],
    });

    const result = await tools.manageGateway.handler({
      action: "bindCustomDomain",
      domain: "api.example.com",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeCertificates).toHaveBeenCalledWith({
      SearchKey: "api.example.com",
    });
    expect(mockBindCustomDomain).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        CertId: "cert-auto-1",
        AccessType: "DIRECT",
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        certificateId: "cert-auto-1",
      },
    });
  });

  it("manageGateway(action=bindCustomDomain) should return certificate selection guidance when multiple match", async () => {
    mockDescribeCertificates.mockResolvedValue({
      Certificates: [
        {
          CertificateId: "cert-a",
          Domain: "api.example.com",
          Alias: "a",
          CertEndTime: "2027-01-01",
        },
        {
          CertificateId: "cert-b",
          Domain: "*.example.com",
          Alias: "b",
          CertEndTime: "2027-06-01",
        },
      ],
    });

    const result = await tools.manageGateway.handler({
      action: "bindCustomDomain",
      domain: "api.example.com",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("匹配证书");
    expect(payload.message).toContain("certificateId");
    expect(payload.data.certificates).toHaveLength(2);
    expect(payload.nextActions?.length).toBeGreaterThanOrEqual(2);
    expect(mockBindCustomDomain).not.toHaveBeenCalled();
  });

  it("manageGateway(action=createRoute) should fail on verify without creating route", async () => {
    mockVerifyHttpServiceRoute.mockResolvedValue({
      Passed: false,
      RequestId: "req-route-verify-fail",
      Ownership: {
        Status: "FAIL",
        Code: "OWNERSHIP_FAILED",
        Message: "ownership fail",
        OwnershipVerification: {
          DnsVerification: [
            {
              Subdomain: "_cb.api.example.com",
              RecordType: "TXT",
              RecordValue: "token-xyz",
            },
          ],
        },
      },
      RouteConflict: { Status: "PASS" },
    });

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      domain: "api.example.com",
      targetName: "helloFn",
      path: "/api/hello",
      upstreamResourceType: "WEB_SCF",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("预检未通过");
    expect(payload.data.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "ownership",
          dnsRecords: [
            {
              subdomain: "_cb.api.example.com",
              recordType: "TXT",
              recordValue: "token-xyz",
            },
          ],
        }),
      ]),
    );
    expect(mockCreateHttpServiceRoute).not.toHaveBeenCalled();
  });

  it("manageGateway(action=bindCustomDomain) should pass accessType and enable", async () => {
    const result = await tools.manageGateway.handler({
      action: "bindCustomDomain",
      domain: "api.example.com",
      certificateId: "cert-1",
      accessType: "CDN",
      enable: false,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockBindCustomDomain).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        CertId: "cert-1",
        AccessType: "CDN",
        Enable: false,
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "bindCustomDomain",
        accessType: "CDN",
        enable: false,
      },
    });
  });

  it("manageGateway(action=bindCustomDomain) should pass customCname for CUSTOM access", async () => {
    const result = await tools.manageGateway.handler({
      action: "bindCustomDomain",
      domain: "api.example.com",
      certificateId: "cert-1",
      accessType: "CUSTOM",
      customCname: "origin.example.com",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockBindCustomDomain).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        CertId: "cert-1",
        AccessType: "CUSTOM",
        CustomCname: "origin.example.com",
      },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "bindCustomDomain",
        accessType: "CUSTOM",
        customCname: "origin.example.com",
      },
    });
  });

  it("manageGateway(action=bindCustomDomain) should require customCname for CUSTOM access", async () => {
    const result = await tools.manageGateway.handler({
      action: "bindCustomDomain",
      domain: "api.example.com",
      certificateId: "cert-1",
      accessType: "CUSTOM",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("customCname");
    expect(mockBindCustomDomain).not.toHaveBeenCalled();
  });

  it("manageGateway(action=bindCustomDomain) should reject customCname without CUSTOM access", async () => {
    const result = await tools.manageGateway.handler({
      action: "bindCustomDomain",
      domain: "api.example.com",
      certificateId: "cert-1",
      customCname: "origin.example.com",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("customCname");
    expect(mockBindCustomDomain).not.toHaveBeenCalled();
  });

  it("manageGateway(action=deleteCustomDomain) should guide deleting routes first", async () => {
    mockDeleteCustomDomain.mockRejectedValue(
      new Error(
        "Domain api.example.com has 2 route binding(s) (/a, /b). Please delete the routes before deleting the domain.",
      ),
    );

    const result = await tools.manageGateway.handler({
      action: "deleteCustomDomain",
      domain: "api.example.com",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("先删除路由");
    expect(payload.nextActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool: "manageGateway",
          action: "deleteRoute",
        }),
      ]),
    );
  });

  it("manageGateway(action=deleteCustomDomain) should delete custom domain", async () => {
    const result = await tools.manageGateway.handler({
      action: "deleteCustomDomain",
      domain: "api.example.com",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockDeleteCustomDomain).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: "api.example.com",
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "deleteCustomDomain",
        domain: "api.example.com",
      },
    });
  });

  it("queryGateway(action=getPrivilege) should return service and auth status", async () => {
    mockCommonServiceCall.mockResolvedValue({
      EnableService: false,
      EnableAuth: true,
    });

    const result = await tools.queryGateway.handler({
      action: "getPrivilege",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "DescribeCloudBaseGWPrivilege",
      Param: { ServiceId: "env-test" },
    });
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "getPrivilege",
        enableService: false,
        enableAuth: true,
      },
    });
    expect(payload.message).toContain("未开启");
    expect(payload.nextActions).toEqual([
      expect.objectContaining({
        tool: "manageGateway",
        action: "enableService",
      }),
    ]);
  });

  it("queryGateway(action=getPrivilege) should report unknown status when API returns missing fields", async () => {
    mockCommonServiceCall.mockResolvedValue({});

    const result = await tools.queryGateway.handler({
      action: "getPrivilege",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(payload.data.enableService).toBe(false);
    expect(payload.data.enableAuth).toBe(false);
    expect(payload.message).toContain("未知");
  });

  it("queryGateway(action=getPrivilege) should not suggest enable when service is on", async () => {
    mockCommonServiceCall.mockResolvedValue({
      EnableService: true,
      EnableAuth: false,
    });

    const result = await tools.queryGateway.handler({
      action: "getPrivilege",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(payload.data.enableService).toBe(true);
    expect(payload.message).toContain("已开启");
    expect(payload.nextActions).toBeUndefined();
  });

  it("manageGateway(action=enableService) should turn on the gateway service", async () => {
    const result = await tools.manageGateway.handler({
      action: "enableService",
      enable: true,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockSwitchAuth).toHaveBeenCalledWith(true);
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "enableService",
        enable: true,
      },
    });
    expect(payload.message).toContain("开启成功");
    expect(payload.nextActions).toEqual([
      expect.objectContaining({
        tool: "queryGateway",
        action: "getPrivilege",
      }),
    ]);
  });

  it("manageGateway(action=enableService) should require enable parameter", async () => {
    const result = await tools.manageGateway.handler({
      action: "enableService",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("enable");
    expect(mockSwitchAuth).not.toHaveBeenCalled();
  });

  it("manageGateway(action=authSwitch) should switch auth via ModifyCloudBaseGWPrivilege", async () => {
    const result = await tools.manageGateway.handler({
      action: "authSwitch",
      enable: true,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "ModifyCloudBaseGWPrivilege",
      Param: {
        ServiceId: "env-test",
        Options: [{ Key: "authswitch", Value: "true" }],
      },
    });
    expect(mockCommonServiceCall.mock.calls.at(-1)?.[0].Param).not.toHaveProperty("EnableService");
    expect(payload).toMatchObject({
      success: true,
      data: {
        action: "authSwitch",
        enable: true,
      },
    });
    expect(payload.message).toContain("鉴权开启成功");
  });

  it("manageGateway(action=authSwitch) does not disable the HTTP service when auth is turned off", async () => {
    const result = await tools.manageGateway.handler({
      action: "authSwitch",
      enable: false,
    });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(mockCommonServiceCall).toHaveBeenCalledWith({
      Action: "ModifyCloudBaseGWPrivilege",
      Param: {
        ServiceId: "env-test",
        Options: [{ Key: "authswitch", Value: "false" }],
      },
    });
    expect(mockCommonServiceCall.mock.calls.at(-1)?.[0].Param).not.toHaveProperty("EnableService");
  });

  it("manageGateway(action=authSwitch) should require enable parameter", async () => {
    const result = await tools.manageGateway.handler({
      action: "authSwitch",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("enable");
    expect(mockCommonServiceCall).not.toHaveBeenCalled();
  });

  it("manageGateway(action=createRoute) should warn when gateway service is off", async () => {
    mockCommonServiceCall.mockResolvedValue({
      EnableService: false,
      EnableAuth: false,
    });

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      targetName: "helloFn",
      path: "api/hello",
      upstreamResourceType: "WEB_SCF",
      auth: false,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(payload.message).toContain("HTTP 网关总开关未开启");
    expect(payload.message).toContain("HTTPSERVICE_NONACTIVATED");
    expect(payload.nextActions[0]).toEqual(
      expect.objectContaining({
        tool: "manageGateway",
        action: "enableService",
      }),
    );
  });

  it("manageGateway(action=createRoute) should not warn when gateway service is on", async () => {
    mockCommonServiceCall.mockResolvedValue({
      EnableService: true,
      EnableAuth: false,
    });

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      targetName: "helloFn",
      path: "api/hello",
      upstreamResourceType: "WEB_SCF",
      auth: false,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(payload.message).not.toContain("总开关未开启");
    expect(payload.message).not.toContain("HTTPSERVICE_NONACTIVATED");
  });

  it("manageGateway(action=createRoute) should not fail when privilege probe errors", async () => {
    mockCommonServiceCall.mockRejectedValue(new Error("probe failed"));

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      targetName: "helloFn",
      path: "api/hello",
      upstreamResourceType: "WEB_SCF",
      auth: false,
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(payload.message).toContain("无法确认 HTTP 网关开关状态");
    expect(mockCreateHttpServiceRoute).toHaveBeenCalled();
  });

  /**
   * F1：平台侧不校验 UpstreamResourceName，不存在的上游也会真实落库形成悬空路由。
   * 期望：能证明「不存在」时拒绝；证明不了时 fail-open 放行。
   */
  const buildManagerWithUpstreams = (opts: {
    functionNames?: string[];
    functionListError?: Error;
    serverNames?: string[];
  }) =>
    ({
      env: {
        describeHttpServiceRoute: mockDescribeHttpServiceRoute,
        createHttpServiceRoute: mockCreateHttpServiceRoute,
        modifyHttpServiceRoute: mockModifyHttpServiceRoute,
        deleteHttpServiceRoute: mockDeleteHttpServiceRoute,
        bindCustomDomain: mockBindCustomDomain,
        deleteCustomDomain: mockDeleteCustomDomain,
        verifyHttpServiceRoute: mockVerifyHttpServiceRoute,
        describeCertificates: mockDescribeCertificates,
      },
      commonService: vi.fn(() => ({ call: mockCommonServiceCall })),
      access: { switchAuth: mockSwitchAuth },
      functions: {
        getFunctionList: vi.fn(async () => {
          if (opts.functionListError) {
            throw opts.functionListError;
          }
          const names = opts.functionNames ?? [];
          return {
            Functions: names.map((name) => ({ FunctionName: name })),
            TotalCount: names.length,
          };
        }),
      },
      cloudrun: {
        list: vi.fn(async () => {
          const names = opts.serverNames ?? [];
          return {
            ServerList: names.map((name) => ({ ServerName: name })),
            Total: names.length,
          };
        }),
      },
    }) as any;

  it("manageGateway(action=createRoute) rejects a non-existent SCF upstream without creating the route", async () => {
    mockGetCloudBaseManager.mockResolvedValue(
      buildManagerWithUpstreams({ functionNames: ["otherFn"] }),
    );

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      domain: "api.example.com",
      path: "/nope",
      targetName: "__mcp_e2e_nope__",
      upstreamResourceType: "WEB_SCF",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("上游目标不存在");
    expect(payload.data.candidates).toEqual(["otherFn"]);
    expect(payload.data.action).toBe("createRoute");
    // 关键：不存在的上游绝不落库（否则就是 F1 的悬空路由）
    expect(mockCreateHttpServiceRoute).not.toHaveBeenCalled();
  });

  it("manageGateway(action=createRoute) still creates the route when the SCF upstream exists", async () => {
    mockGetCloudBaseManager.mockResolvedValue(
      buildManagerWithUpstreams({ functionNames: ["helloFn", "otherFn"] }),
    );

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      domain: "api.example.com",
      path: "/api/hello",
      targetName: "helloFn",
      upstreamResourceType: "WEB_SCF",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(mockCreateHttpServiceRoute).toHaveBeenCalled();
  });

  it("manageGateway(action=createRoute) fails open when the upstream list API errors", async () => {
    mockGetCloudBaseManager.mockResolvedValue(
      buildManagerWithUpstreams({ functionListError: new Error("ListFunctions denied") }),
    );

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      domain: "api.example.com",
      path: "/api/hello",
      targetName: "helloFn",
      upstreamResourceType: "WEB_SCF",
    });
    const payload = JSON.parse(result.content[0].text);

    // 校验不了不能阻塞用户创建合法路由
    expect(payload.success).toBe(true);
    expect(mockCreateHttpServiceRoute).toHaveBeenCalled();
  });

  it("manageGateway(action=createRoute) rejects a non-existent CBR upstream", async () => {
    mockGetCloudBaseManager.mockResolvedValue(
      buildManagerWithUpstreams({ serverNames: ["other-svc"] }),
    );

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      domain: "api.example.com",
      path: "/api/run",
      targetName: "ghost-svc",
      upstreamResourceType: "CBR",
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("上游目标不存在");
    expect(payload.data.candidates).toEqual(["other-svc"]);
    expect(mockCreateHttpServiceRoute).not.toHaveBeenCalled();
  });

  it("manageGateway(action=createRoute) does not probe STATIC_STORE/LH upstreams", async () => {
    mockGetCloudBaseManager.mockResolvedValue(buildManagerWithUpstreams({}));

    const result = await tools.manageGateway.handler({
      action: "createRoute",
      domain: "api.example.com",
      path: "/",
      targetName: "staticstore",
      upstreamResourceType: "STATIC_STORE",
    });
    const payload = JSON.parse(result.content[0].text);

    // STATIC_STORE 的资源名是实例名/固定别名，无可靠列举通路 → 不校验、不阻塞
    expect(payload.success).toBe(true);
    expect(mockCreateHttpServiceRoute).toHaveBeenCalled();
  });

  it("manageGateway(action=createRoute) should pass STORAGE upstream with CORS/rewrite/QPS/extension", async () => {
    const result = await tools.manageGateway.handler({
      action: "createRoute",
      domain: "api.example.com",
      path: "/cos",
      targetName: "storage-instance",
      upstreamResourceType: "STORAGE",
      enableSafeDomain: false,
      pathRewrite: { prefix: "/v1" },
      qpsPolicy: { total: 100, perClient: { limitBy: "ClientIP", limitValue: 10 } },
      extension: {
        headersHandler: {
          responseHeadersToAdd: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }],
        },
      },
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(true);
    expect(payload.data.upstreamResourceType).toBe("STORAGE");
    expect(payload.data.enableSafeDomain).toBe(false);
    expect(mockCreateHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        Routes: [
          {
            Path: "/cos",
            UpstreamResourceType: "STORAGE",
            UpstreamResourceName: "storage-instance",
            EnableSafeDomain: false,
            PathRewrite: { Prefix: "/v1" },
            QPSPolicy: {
              QPSTotal: 100,
              QPSPerClient: { LimitBy: "ClientIP", LimitValue: 10 },
            },
            Extension: {
              HeadersHandler: {
                ResponseHeadersToAdd: [
                  { Key: "X-Frame-Options", Value: "SAMEORIGIN" },
                ],
              },
            },
          },
        ],
      },
    });
  });

  it("manageGateway(action=createRoute) should pass domain-level protocol and extension", async () => {
    await tools.manageGateway.handler({
      action: "createRoute",
      domain: "api.example.com",
      path: "/cos",
      targetName: "storage-instance",
      upstreamResourceType: "STORAGE",
      protocol: "HTTP_AND_HTTPS",
      domainExtension: {
        cache: {
          rules: [
            {
              enable: true,
              condition: { target: "file_extension", matchType: "suffix", values: [".js"] },
              actions: [{ type: "Cache", cache: { cacheTime: 3600 } }],
            },
          ],
        },
      },
    });

    expect(mockCreateHttpServiceRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        Domain: expect.objectContaining({
          Domain: "api.example.com",
          Protocol: "HTTP_AND_HTTPS",
          Extension: {
            Cache: {
              Rules: [
                {
                  Enable: true,
                  Condition: {
                    Target: "file_extension",
                    MatchType: "suffix",
                    Values: [".js"],
                  },
                  Actions: [{ Type: "Cache", Cache: { CacheTime: 3600 } }],
                },
              ],
            },
          },
        }),
      }),
    );
  });

  it("queryGateway(action=getSecurity) should return camelCase rules for a domain and filter by ruleType", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 1,
      Domains: [
        {
          Domain: "api.example.com",
          DomainType: "CUSTOM",
          AccessType: "DIRECT",
          IsDefault: false,
          Enable: true,
          Status: "SUCCESS",
          Extension: {
            Security: {
              Rules: [
                {
                  RuleType: "BASIC",
                  Description: "IP 黑名单",
                  Enable: true,
                  Action: "DENY",
                  Conditions: [
                    { Target: "CLIENT_IP", MatchType: "EQ", Values: ["1.2.3.4"] },
                  ],
                },
                {
                  RuleType: "PRECISE",
                  Description: "放行 GET",
                  Enable: false,
                  Action: "ALLOW",
                  Priority: 10,
                  Conditions: [
                    { Target: "METHOD", MatchType: "EQ", Values: ["GET"] },
                  ],
                },
              ],
            },
          },
          Routes: [],
        },
      ],
      RequestId: "req-security-get",
    });

    const all = await tools.queryGateway.handler({
      action: "getSecurity",
      domain: "api.example.com",
    });
    const allPayload = JSON.parse(all.content[0].text);
    expect(allPayload.success).toBe(true);
    expect(allPayload.data.total).toBe(2);
    expect(allPayload.data.basic.total).toBe(1);
    expect(allPayload.data.precise.total).toBe(1);
    expect(allPayload.data.rules[0]).toEqual({
      description: "IP 黑名单",
      enable: true,
      ruleType: "BASIC",
      action: "DENY",
      conditions: [
        { target: "CLIENT_IP", matchType: "EQ", values: ["1.2.3.4"] },
      ],
    });
    expect(allPayload.data.rules[1]).toEqual({
      description: "放行 GET",
      enable: false,
      ruleType: "PRECISE",
      action: "ALLOW",
      priority: 10,
      conditions: [{ target: "METHOD", matchType: "EQ", values: ["GET"] }],
    });

    const precise = await tools.queryGateway.handler({
      action: "getSecurity",
      domain: "api.example.com",
      ruleType: "PRECISE",
    });
    const precisePayload = JSON.parse(precise.content[0].text);
    expect(precisePayload.data.ruleType).toBe("PRECISE");
    expect(precisePayload.data.total).toBe(1);
    expect(precisePayload.data.rules).toHaveLength(1);
    expect(precisePayload.data.rules[0].ruleType).toBe("PRECISE");
    expect(precisePayload.data.basic.total).toBe(1);
    expect(precisePayload.data.precise.total).toBe(1);
  });

  it("queryGateway(action=getSecurity) should return a custom domain overview when domain is omitted", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 2,
      Domains: [
        {
          Domain: "env-test.service.tcloudbase.com",
          DomainType: "HTTPSERVICE",
          IsDefault: true,
          Enable: true,
          Status: "SUCCESS",
          Routes: [],
        },
        {
          Domain: "api.example.com",
          DomainType: "CUSTOM",
          AccessType: "CDN",
          IsDefault: false,
          Enable: true,
          Status: "SUCCESS",
          UpdateTime: "2026-12-01 10:00:00",
          Extension: {
            Security: {
              Rules: [
                {
                  RuleType: "BASIC",
                  Description: "IP 黑名单",
                  Enable: true,
                  Action: "DENY",
                  Conditions: [
                    { Target: "CLIENT_IP", MatchType: "EQ", Values: ["1.2.3.4"] },
                  ],
                },
                {
                  RuleType: "PRECISE",
                  Description: "停用规则",
                  Enable: false,
                  Action: "OBSERVE",
                  Conditions: [{ Target: "UA", MatchType: "EMPTY" }],
                },
              ],
            },
          },
          Routes: [],
        },
      ],
      RequestId: "req-security-overview",
    });

    const result = await tools.queryGateway.handler({ action: "getSecurity" });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(payload.data.total).toBe(1);
    expect(payload.data.domains).toEqual([
      expect.objectContaining({
        domain: "api.example.com",
        basic: { total: 1, enabled: 1 },
        precise: { total: 1, enabled: 0 },
      }),
    ]);
  });

  it("queryGateway(action=getSecurity) should reject ruleType without domain", async () => {
    const result = await tools.queryGateway.handler({
      action: "getSecurity",
      ruleType: "BASIC",
    });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("domain");
  });

  it("manageGateway(action=setSecurity) should pass security rules based on the existing domain record", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 1,
      Domains: [
        {
          Domain: "api.example.com",
          DomainType: "CUSTOM",
          AccessType: "DIRECT",
          IsDefault: false,
          Enable: true,
          Status: "SUCCESS",
          CertId: "cert-1",
          Protocol: "HTTP_AND_HTTPS",
          Routes: [],
        },
      ],
      RequestId: "req-security",
    });

    const result = await tools.manageGateway.handler({
      action: "setSecurity",
      domain: "api.example.com",
      rules: [
        {
          ruleType: "PRECISE",
          description: "放行 GET",
          action: "ALLOW",
          priority: 10,
          enable: false,
          conditions: [
            { target: "METHOD", matchType: "EQ", values: ["get"] },
          ],
        },
        {
          ruleType: "BASIC",
          description: "IP 黑名单",
          conditions: [
            { target: "CLIENT_IP", matchType: "EQ", values: ["1.2.3.4"] },
          ],
        },
      ],
    });

    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: {
        Domain: "api.example.com",
        AccessType: "DIRECT",
        CertId: "cert-1",
        Enable: true,
        Protocol: "HTTP_AND_HTTPS",
        Extension: {
          Security: {
            Rules: [
              {
                RuleType: "BASIC",
                Description: "IP 黑名单",
                Enable: true,
                Action: "DENY",
                Conditions: [
                  { Target: "CLIENT_IP", MatchType: "EQ", Values: ["1.2.3.4"] },
                ],
              },
              {
                RuleType: "PRECISE",
                Description: "放行 GET",
                Enable: false,
                Action: "ALLOW",
                Priority: 10,
                Conditions: [
                  { Target: "METHOD", MatchType: "EQ", Values: ["GET"] },
                ],
              },
            ],
          },
        },
      },
    });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(payload.data.mode).toBe("full");
    expect(payload.data.basic.total).toBe(1);
    expect(payload.data.precise.total).toBe(1);
  });

  it("manageGateway(action=setSecurity) should preserve existing domain extension when setting security rules", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 1,
      Domains: [
        {
          Domain: "api.example.com",
          DomainType: "CUSTOM",
          AccessType: "DIRECT",
          IsDefault: false,
          Enable: true,
          Status: "SUCCESS",
          Extension: {
            Cache: { Rules: [{ Description: "existing cache" }] },
          },
          Routes: [],
        },
      ],
      RequestId: "req-existing-ext",
    });

    await tools.manageGateway.handler({
      action: "setSecurity",
      domain: "api.example.com",
      rules: [
        {
          ruleType: "BASIC",
          description: "IP 黑名单",
          conditions: [
            { target: "CLIENT_IP", matchType: "EQ", values: ["1.2.3.4"] },
          ],
        },
      ],
    });

    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        Domain: expect.objectContaining({
          Domain: "api.example.com",
          Extension: {
            Cache: { Rules: [{ Description: "existing cache" }] },
            Security: {
              Rules: [
                {
                  RuleType: "BASIC",
                  Description: "IP 黑名单",
                  Enable: true,
                  Action: "DENY",
                  Conditions: [
                    { Target: "CLIENT_IP", MatchType: "EQ", Values: ["1.2.3.4"] },
                  ],
                },
              ],
            },
          },
        }),
      }),
    );
  });

  it("manageGateway(action=setSecurity) should allow clearing domain security rules with an empty list", async () => {
    await tools.manageGateway.handler({
      action: "setSecurity",
      domain: "api.example.com",
      rules: [],
    });

    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        Domain: expect.objectContaining({
          Domain: "api.example.com",
          Extension: { Security: { Rules: [] } },
        }),
      }),
    );
  });

  it("manageGateway(action=setSecurity) should reject security rules on the default domain", async () => {
    const result = await tools.manageGateway.handler({
      action: "setSecurity",
      domain: "env-123.ap-shanghai.app.tcloudbase.com",
      rules: [
        {
          ruleType: "BASIC",
          description: "UA 为空",
          conditions: [{ target: "UA", matchType: "EMPTY" }],
        },
      ],
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("默认域名不支持安全防护配置");
    expect(mockModifyHttpServiceRoute).not.toHaveBeenCalled();
  });

  it("manageGateway(action=setSecurity) should reject a domain that is not connected", async () => {
    const result = await tools.manageGateway.handler({
      action: "setSecurity",
      domain: "missing.example.com",
      rules: [],
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("尚未接入");
    expect(mockModifyHttpServiceRoute).not.toHaveBeenCalled();
  });

  it("manageGateway(action=setSecurity) should require rules", async () => {
    const result = await tools.manageGateway.handler({
      action: "setSecurity",
      domain: "api.example.com",
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("rules");
    expect(mockModifyHttpServiceRoute).not.toHaveBeenCalled();
  });

  it("manageGateway(action=setSecurity) should reject invalid security rules before calling the API", async () => {
    const result = await tools.manageGateway.handler({
      action: "setSecurity",
      domain: "api.example.com",
      rules: [
        {
          ruleType: "BASIC",
          description: "bad",
          priority: 1,
          conditions: [
            { target: "CLIENT_IP", matchType: "EQ", values: ["999.1.1.1"] },
            { target: "UA", matchType: "EMPTY" },
          ],
        },
      ],
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("rules[0].priority");
    expect(payload.message).toContain("rules[0].conditions BASIC");
    expect(payload.message).toContain("rules[0].conditions[0].values[0]");
    expect(mockModifyHttpServiceRoute).not.toHaveBeenCalled();
  });

  it("manageGateway(action=setSecurity) should scoped-replace security rules and preserve other extension config", async () => {
    const existingPreciseRule = {
      RuleType: "PRECISE",
      Description: "旧 PRECISE",
      Enable: true,
      Action: "DENY",
      Priority: 1,
      Conditions: [{ Target: "METHOD", MatchType: "EQ", Values: ["POST"] }],
    };
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 1,
      Domains: [
        {
          Domain: "api.example.com",
          DomainType: "CUSTOM",
          AccessType: "DIRECT",
          IsDefault: false,
          Enable: true,
          Status: "SUCCESS",
          Protocol: "HTTP_AND_HTTPS",
          Extension: {
            Cache: { Rules: [{ Description: "existing cache" }] },
            Security: {
              Rules: [
                {
                  RuleType: "BASIC",
                  Description: "旧 BASIC",
                  Enable: true,
                  Action: "DENY",
                  Conditions: [
                    { Target: "CLIENT_IP", MatchType: "EQ", Values: ["1.1.1.1"] },
                  ],
                },
                existingPreciseRule,
              ],
            },
          },
          Routes: [
            {
              Path: "/api",
              UpstreamResourceType: "CBR",
              UpstreamResourceName: "svc",
              Enable: true,
            },
          ],
        },
      ],
      RequestId: "req-scoped",
    });

    const result = await tools.manageGateway.handler({
      action: "setSecurity",
      domain: "api.example.com",
      ruleType: "BASIC",
      rules: [
        {
          description: "新 BASIC",
          action: "ALLOW",
          conditions: [{ target: "UA", matchType: "EMPTY" }],
        },
      ],
    });

    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        Domain: expect.objectContaining({
          Extension: {
            Cache: { Rules: [{ Description: "existing cache" }] },
            Security: {
              Rules: [
                {
                  RuleType: "BASIC",
                  Description: "新 BASIC",
                  Enable: true,
                  Action: "ALLOW",
                  Conditions: [
                    { Target: "UA", MatchType: "EMPTY", Values: [] },
                  ],
                },
                existingPreciseRule,
              ],
            },
          },
        }),
      }),
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(true);
    expect(payload.data.mode).toBe("scoped");
    expect(payload.data.ruleType).toBe("BASIC");
  });

  it("manageGateway(action=setSecurity) full replace should keep existing HeadersHandler but replace all security rules", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 1,
      Domains: [
        {
          Domain: "api.example.com",
          DomainType: "CUSTOM",
          AccessType: "DIRECT",
          IsDefault: false,
          Enable: true,
          Status: "SUCCESS",
          Protocol: "HTTP_AND_HTTPS",
          Extension: {
            HeadersHandler: {
              ResponseHeadersToAdd: [{ Key: "X-Test", Value: "1" }],
            },
            Security: {
              Rules: [
                {
                  RuleType: "PRECISE",
                  Description: "旧 PRECISE",
                  Enable: true,
                  Action: "DENY",
                  Conditions: [
                    { Target: "METHOD", MatchType: "EQ", Values: ["POST"] },
                  ],
                },
              ],
            },
          },
          Routes: [
            {
              Path: "/api",
              UpstreamResourceType: "CBR",
              UpstreamResourceName: "svc",
              Enable: true,
            },
          ],
        },
      ],
      RequestId: "req-full",
    });

    await tools.manageGateway.handler({
      action: "setSecurity",
      domain: "api.example.com",
      rules: [
        {
          ruleType: "BASIC",
          description: "新 BASIC",
          conditions: [{ target: "UA", matchType: "EMPTY" }],
        },
      ],
    });

    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        Domain: expect.objectContaining({
          Extension: {
            HeadersHandler: {
              ResponseHeadersToAdd: [{ Key: "X-Test", Value: "1" }],
            },
            Security: {
              Rules: [
                {
                  RuleType: "BASIC",
                  Description: "新 BASIC",
                  Enable: true,
                  Action: "DENY",
                  Conditions: [
                    { Target: "UA", MatchType: "EMPTY", Values: [] },
                  ],
                },
              ],
            },
          },
        }),
      }),
    );
  });

  it("manageGateway(action=setSecurity) should reject a scoped security ruleType mismatch", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 1,
      Domains: [
        {
          Domain: "api.example.com",
          DomainType: "CUSTOM",
          AccessType: "DIRECT",
          IsDefault: false,
          Enable: true,
          Status: "SUCCESS",
          Routes: [
            {
              Path: "/api",
              UpstreamResourceType: "CBR",
              UpstreamResourceName: "svc",
              Enable: true,
            },
          ],
        },
      ],
      RequestId: "req-mismatch",
    });

    const result = await tools.manageGateway.handler({
      action: "setSecurity",
      domain: "api.example.com",
      ruleType: "BASIC",
      rules: [
        {
          ruleType: "PRECISE",
          description: "错配",
          conditions: [{ target: "METHOD", matchType: "EQ", values: ["GET"] }],
        },
      ],
    });

    const payload = JSON.parse(result.content[0].text);
    expect(payload.success).toBe(false);
    expect(payload.message).toContain("ruleType");
    expect(mockModifyHttpServiceRoute).not.toHaveBeenCalled();
  });

  it("manageGateway(action=updateRoute) should carry over untouched route and domain fields", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 1,
      Domains: [
        {
          Domain: "api.example.com",
          DomainType: "CUSTOM",
          IsDefault: false,
          Enable: true,
          Status: "SUCCESS",
          Protocol: "HTTP_AND_HTTPS",
          Routes: [
            {
              Path: "/api",
              UpstreamResourceType: "CBR",
              UpstreamResourceName: "svc",
              EnableAuth: true,
              EnableSafeDomain: true,
              EnablePathTransmission: true,
              PathRewrite: { Prefix: "/legacy" },
              QPSPolicy: { QPSTotal: 50 },
              Enable: true,
            },
          ],
        },
      ],
      RequestId: "req-route-list",
    });

    await tools.manageGateway.handler({
      action: "updateRoute",
      domain: "api.example.com",
      path: "/api",
      targetName: "svc",
      upstreamResourceType: "CBR",
      qpsPolicy: { total: 200 },
    });

    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        Domain: expect.objectContaining({
          Protocol: "HTTP_AND_HTTPS",
          Routes: [
            expect.objectContaining({
              Path: "/api",
              EnableAuth: true,
              EnableSafeDomain: true,
              EnablePathTransmission: true,
              PathRewrite: { Prefix: "/legacy" },
              QPSPolicy: { QPSTotal: 200 },
              Enable: true,
            }),
          ],
        }),
      }),
    );
  });

  it("manageGateway(action=disableRoute) should preserve CORS/rewrite/QPS/extension", async () => {
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: 1,
      Domains: [
        {
          Domain: "api.example.com",
          DomainType: "CUSTOM",
          IsDefault: false,
          Enable: true,
          Status: "SUCCESS",
          Routes: [
            {
              Path: "/api",
              UpstreamResourceType: "CBR",
              UpstreamResourceName: "svc",
              EnableAuth: false,
              EnableSafeDomain: true,
              EnablePathTransmission: true,
              PathRewrite: { Prefix: "/v2" },
              QPSPolicy: { QPSTotal: 30 },
              Enable: true,
            },
          ],
        },
      ],
      RequestId: "req-route-list",
    });

    await tools.manageGateway.handler({
      action: "disableRoute",
      domain: "api.example.com",
      path: "/api",
    });

    expect(mockModifyHttpServiceRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        Domain: expect.objectContaining({
          Routes: [
            expect.objectContaining({
              Path: "/api",
              Enable: false,
              EnableSafeDomain: true,
              PathRewrite: { Prefix: "/v2" },
              QPSPolicy: { QPSTotal: 30 },
            }),
          ],
        }),
      }),
    );
  });

  it("manageGateway(action=purgeCache) should submit a cache purge task", async () => {
    const result = await tools.manageGateway.handler({
      action: "purgeCache",
      domain: "api.example.com",
      purgeType: "PURGE_URL",
      targets: ["https://api.example.com/static/a.js"],
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockPurgeHttpServiceCache).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: "api.example.com",
      CacheType: "CDN",
      PurgeType: "PURGE_URL",
      Targets: ["https://api.example.com/static/a.js"],
    });
    expect(payload.success).toBe(true);
    expect(payload.data.taskId).toBe("task-1");
  });

  it("manageGateway(action=purgeCache) should require targets", async () => {
    const result = await tools.manageGateway.handler({
      action: "purgeCache",
      domain: "api.example.com",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("targets");
    expect(mockPurgeHttpServiceCache).not.toHaveBeenCalled();
  });

  it("queryGateway(action=cachePurgeTask) should list purge tasks for a domain", async () => {
    const result = await tools.queryGateway.handler({
      action: "cachePurgeTask",
      domain: "api.example.com",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(mockDescribeCachePurgeTask).toHaveBeenCalledWith({
      EnvId: "env-test",
      Domain: "api.example.com",
      CacheType: "CDN",
    });
    expect(payload.success).toBe(true);
    expect(payload.data.total).toBe(1);
    expect(payload.data.tasks[0].TaskId).toBe("task-1");
  });

  it("queryGateway(action=cachePurgeTask) should require domain", async () => {
    const result = await tools.queryGateway.handler({ action: "cachePurgeTask" });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("domain");
  });

  /** 用指定的域名 + 接入方式替换域名列表，供缓存层判定用例使用。 */
  const stubDomains = (
    ...domains: Array<{ Domain: string; AccessType: string }>
  ) =>
    mockDescribeHttpServiceRoute.mockResolvedValue({
      OriginDomain: "origin.service.tcloudbase.com",
      TotalCount: domains.length,
      Domains: domains.map((item) => ({
        DomainType: "HTTPSERVICE",
        IsDefault: false,
        Enable: true,
        Status: "SUCCESS",
        Routes: [],
        ...item,
      })),
      RequestId: "req-domain-list",
    });

  it("manageGateway(action=purgeCache) should reject a DIRECT domain instead of guessing CDN", async () => {
    stubDomains({ Domain: "direct.example.com", AccessType: "DIRECT" });

    const result = await tools.manageGateway.handler({
      action: "purgeCache",
      domain: "direct.example.com",
      purgeType: "PURGE_URL",
      targets: ["https://direct.example.com/a.js"],
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("DIRECT");
    expect(payload.message).toContain("CDN");
    expect(mockPurgeHttpServiceCache).not.toHaveBeenCalled();
  });

  it("queryGateway(action=cachePurgeTask) should reject a DIRECT domain", async () => {
    stubDomains({ Domain: "direct.example.com", AccessType: "DIRECT" });

    const result = await tools.queryGateway.handler({
      action: "cachePurgeTask",
      domain: "direct.example.com",
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("DIRECT");
    expect(mockDescribeCachePurgeTask).not.toHaveBeenCalled();
  });

  it("manageGateway(action=purgeCache) should pick EO from the domain access type", async () => {
    stubDomains({ Domain: "eo.example.com", AccessType: "EO" });

    await tools.manageGateway.handler({
      action: "purgeCache",
      domain: "eo.example.com",
      purgeType: "PURGE_PREFIX",
      targets: ["/static/"],
    });

    expect(mockPurgeHttpServiceCache).toHaveBeenCalledWith(
      expect.objectContaining({
        Domain: "eo.example.com",
        CacheType: "EO",
      }),
    );
  });

  it("manageGateway(action=purgeCache) should reject a cacheType that contradicts the access type", async () => {
    stubDomains({ Domain: "eo.example.com", AccessType: "EO" });

    const result = await tools.manageGateway.handler({
      action: "purgeCache",
      domain: "eo.example.com",
      cacheType: "CDN",
      purgeType: "PURGE_HOST",
      targets: ["eo.example.com"],
    });

    const payload = JSON.parse(result.content[0].text);

    expect(payload.success).toBe(false);
    expect(payload.message).toContain("EO");
    expect(payload.message).toContain("CDN");
    expect(mockPurgeHttpServiceCache).not.toHaveBeenCalled();
  });

  it("manageGateway(action=bindCustomDomain) should pass domain protocol", async () => {
    await tools.manageGateway.handler({
      action: "bindCustomDomain",
      domain: "api.example.com",
      certificateId: "cert-1",
      protocol: "HTTP_TO_HTTPS",
    });

    expect(mockBindCustomDomain).toHaveBeenCalledWith(
      expect.objectContaining({
        Domain: expect.objectContaining({
          Domain: "api.example.com",
          Protocol: "HTTP_TO_HTTPS",
        }),
      }),
    );
  });
});
