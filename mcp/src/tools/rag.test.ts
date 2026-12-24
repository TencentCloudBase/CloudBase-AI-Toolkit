import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n/index.js";
import type { ExtendedMcpServer } from "../server.js";

const { mockGetCloudBaseManager, mockCreateCloudBaseManagerWithOptions } = vi.hoisted(() => ({
  mockGetCloudBaseManager: vi.fn(),
  mockCreateCloudBaseManagerWithOptions: vi.fn(),
}));

// 让测试可以把 os.homedir() 指向临时目录，从而控制技能搜索根（<home>/.cloudbase-mcp/...）。
const skillTestState = vi.hoisted(() => ({ home: "" }));

// 让测试可以模拟 Windows 上删目录失败（EPERM），其余 fs 调用照常落到真实文件系统。
const fsTestState = vi.hoisted(() => ({
  failRmWhen: null as string | null,
  failLeftoverScan: false,
}));

vi.mock("os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("os")>();
  return {
    ...actual,
    default: actual,
    homedir: () => skillTestState.home || actual.homedir(),
  };
});

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  const rm = (target: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
    if (fsTestState.failRmWhen && String(target).includes(fsTestState.failRmWhen)) {
      return Promise.reject(
        Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }),
      );
    }
    return actual.rm(target, options);
  };
  const readdir = ((target: Parameters<typeof actual.readdir>[0], options?: any) => {
    if (
      fsTestState.failLeftoverScan &&
      options?.withFileTypes === true &&
      String(target).includes(".cloudbase-mcp")
    ) {
      return Promise.reject(
        Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
      );
    }
    return (actual.readdir as (t: unknown, o?: unknown) => Promise<unknown>)(target, options);
  }) as typeof actual.readdir;
  const mocked = { ...actual, rm, readdir };
  return {
    ...mocked,
    default: mocked,
  };
});

vi.mock("../cloudbase-manager.js", () => ({
  getCloudBaseManager: mockGetCloudBaseManager,
  createCloudBaseManagerWithOptions: mockCreateCloudBaseManagerWithOptions,
}));

import {
  SKILL_REMOTE_BASE_URL,
  RESOURCE_DOWNLOAD_FAILURE_BACKOFF_MS,
  __resetResourceDownloadStateForTests,
  __skipFreshCacheChecksForTests,
  __updateResourceCacheForTests,
  __setBeforeDirectorySwapForTests,
  __setResourceDownloadTimeoutForTests,
  buildSkillRawUrl,
  collectSkillMarkdownFiles,
  getCacheTtlMs,
  isDocsHtmlFallback,
  loadSkillIndex,
  registerRagTools,
  resolveDocsMarkdownPath,
  resolveSkillSearchRoots,
  rewriteRelativeLinks,
  warmupHostedResources,
} from "./rag.js";

function createMockServer() {
  const tools: Record<string, { meta: any; handler: (args: any) => Promise<any> }> = {};

  const server: ExtendedMcpServer = {
    registerTool: vi.fn(
      (name: string, meta: any, handler: (args: any) => Promise<any>) => {
        tools[name] = { meta, handler };
      },
    ),
  } as unknown as ExtendedMcpServer;

  return { server, tools };
}

describe("rag tools", () => {
  beforeEach(() => {
    mockGetCloudBaseManager.mockReset();
    mockCreateCloudBaseManagerWithOptions.mockReset();
  });

  it("registerRagTools should not expose the retired searchWeb tool", async () => {
    const { server, tools } = createMockServer();

    await registerRagTools(server);

    expect(tools).not.toHaveProperty("searchWeb");
    expect(tools).toHaveProperty("searchKnowledgeBase");
  });

  it("resolveSkillSearchRoots should prefer the source skills root, then local generated roots, before cache", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rag-skill-roots-"));
    const repoRoot = path.join(tempRoot, "cloudbase-turbo-delploy.feature-test");
    const cliEntryPath = path.join(repoRoot, "mcp", "dist", "cli.cjs");
    const generatedSkills = path.join(
      repoRoot,
      ".generated",
      "compat-config",
      ".codebuddy",
      "skills",
    );
    const sourceSkills = path.join(repoRoot, "config", "source", "skills");
    const cacheSkills = path.join(
      tempRoot,
      ".cloudbase-mcp",
      "web-template",
      ".claude",
      "skills",
    );

    await fs.mkdir(path.dirname(cliEntryPath), { recursive: true });
    await fs.writeFile(cliEntryPath, "");
    await fs.mkdir(generatedSkills, { recursive: true });
    await fs.mkdir(sourceSkills, { recursive: true });
    await fs.mkdir(cacheSkills, { recursive: true });

    const roots = await resolveSkillSearchRoots({
      cliEntryPath,
      homeDir: tempRoot,
    });

    expect(roots).toEqual([sourceSkills, generatedSkills, cacheSkills]);
  });

  it("resolveSkillSearchRoots prefers cached .agents/skills before .claude/skills and works when only .agents/skills exists", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rag-agents-skills-"));
    const cliEntryPath = path.join(tempRoot, "no-repo", "dist", "cli.cjs");
    const agentsCache = path.join(tempRoot, ".cloudbase-mcp", "web-template", ".agents", "skills");
    const claudeCache = path.join(tempRoot, ".cloudbase-mcp", "web-template", ".claude", "skills");

    await fs.mkdir(agentsCache, { recursive: true });
    await fs.mkdir(claudeCache, { recursive: true });

    const bothRoots = await resolveSkillSearchRoots({
      cliEntryPath,
      homeDir: tempRoot,
    });
    expect(bothRoots).toEqual([agentsCache, claudeCache]);

    await fs.rm(claudeCache, { recursive: true, force: true });
    const agentsOnlyRoots = await resolveSkillSearchRoots({
      cliEntryPath,
      homeDir: tempRoot,
    });
    expect(agentsOnlyRoots).toEqual([agentsCache]);
  });

  it("searchKnowledgeBase should no longer expose the retired vector mode", async () => {
    const { server, tools } = createMockServer();

    await registerRagTools(server);

    const { mode, ...rest } = tools.searchKnowledgeBase.meta.inputSchema;

    expect(mode.options).toEqual(["skill", "openapi", "docs"]);
    expect(mode.safeParse("vector").success).toBe(false);
    expect(Object.keys(rest)).toEqual(
      expect.not.arrayContaining([
        "threshold",
        "id",
        "content",
        "options",
        "limit",
      ]),
    );
  });

  it("every skillName example in the description is a real enum value", async () => {
    /**
     * 枚举来自磁盘上的 skills 源，而 `resolveSkillSearchRoots` 用 `process.argv[1]`
     * 往上两级推仓库根 —— vitest 的 argv[1] 指向 `node_modules` 深处，推出来的根
     * 找不到 `config/source/skills`，于是只剩「下载来的 web-template」这一条兜底。
     * 那条兜底要走网络：CI 上偶发失败时枚举就是空的（症状是 `options` undefined，
     * 不是断言不等）。
     *
     * 这里显式把 argv[1] 指向 `<repo>/.probe/sub/probe.js`，让仓库根算对，
     * 这条断言就只依赖仓库里的源文件。
     */
    const prevArgv1 = process.argv[1];
    process.argv[1] = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "../../../.probe/sub/probe.js",
    );
    try {
      const { server, tools } = createMockServer();

      await registerRagTools(server);

      const meta = tools.searchKnowledgeBase.meta;
      const options: string[] = meta.inputSchema.skillName.unwrap().options;
      // 描述里以 `skillName=<值>` 形式的示例，模型会照抄，因此必须都在枚举里
      const examples = [...String(meta.description).matchAll(/skillName=([a-z0-9-]+)/g)].map(
        (match) => match[1],
      );

      expect(examples.length).toBeGreaterThan(0);
      // 先确认枚举真的建起来了：扫不到 skills 时这里会给 undefined，报错信息会误导成断言问题
      expect(Array.isArray(options)).toBe(true);
      expect(options.length).toBeGreaterThan(0);
      expect(examples.filter((name) => !options.includes(name))).toEqual([]);
    } finally {
      process.argv[1] = prevArgv1;
    }
  });

  it("searchKnowledgeBase should expose docs mode and official app.docs actions", async () => {
    const { server, tools } = createMockServer();

    await registerRagTools(server);

    expect(tools.searchKnowledgeBase.meta.inputSchema.mode.options).toEqual([
      "skill",
      "openapi",
      "docs",
    ]);
    expect(tools.searchKnowledgeBase.meta.inputSchema.action).toBeDefined();
    expect(tools.searchKnowledgeBase.meta.inputSchema.moduleName).toBeDefined();
    expect(tools.searchKnowledgeBase.meta.inputSchema.input).toBeDefined();
    expect(tools.searchKnowledgeBase.meta.inputSchema.docPath).toBeDefined();
    expect(tools.searchKnowledgeBase.meta.inputSchema.query).toBeDefined();

    expect(
      tools.searchKnowledgeBase.meta.inputSchema.action.unwrap().options,
    ).toEqual(
      expect.arrayContaining([
        "listModules",
        "listModuleDocs",
        "findByName",
        "readDoc",
        "searchDocs",
      ]),
    );
  });

  it("searchKnowledgeBase docs mode should use public docs sdk without requiring login", async () => {
    const { server, tools } = createMockServer();
    const searchDocs = vi.fn().mockResolvedValue([
      {
        title: "云函数超时说明",
        url: "https://docs.cloudbase.net/cloud-function/timeout",
        content: "云函数默认超时时间说明",
      },
    ]);

    mockGetCloudBaseManager.mockRejectedValue(new Error("AUTH_REQUIRED"));
    mockCreateCloudBaseManagerWithOptions.mockReturnValue({
      docs: {
        searchDocs,
      },
    });

    await registerRagTools(server);

    const result = await tools.searchKnowledgeBase.handler({
      mode: "docs",
      action: "searchDocs",
      query: "云函数 超时",
    });

    expect(mockGetCloudBaseManager).not.toHaveBeenCalled();
    expect(mockCreateCloudBaseManagerWithOptions).toHaveBeenCalledWith({});
    expect(searchDocs).toHaveBeenCalledWith("云函数 超时");
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      success: true,
      data: {
        action: "searchDocs",
        query: "云函数 超时",
        results: [
          {
            title: "云函数超时说明",
          },
        ],
      },
    });
  });

  it("searchKnowledgeBase docs mode should validate action specific params", async () => {
    const { server, tools } = createMockServer();

    mockCreateCloudBaseManagerWithOptions.mockReturnValue({
      docs: {
        readDoc: vi.fn(),
      },
    });

    await registerRagTools(server);

    const result = await tools.searchKnowledgeBase.handler({
      mode: "docs",
      action: "readDoc",
    });

    expect(JSON.parse(result.content[0].text)).toMatchObject({
      success: false,
      message: expect.stringContaining("docPath"),
    });
  });

  it("readDoc should request the .md address and report the resolved path", async () => {
    const { server, tools } = createMockServer();
    const readDoc = vi.fn().mockResolvedValue("# 快速开始\n正文");

    mockCreateCloudBaseManagerWithOptions.mockReturnValue({ docs: { readDoc } });

    await registerRagTools(server);

    const result = await tools.searchKnowledgeBase.handler({
      mode: "docs",
      action: "readDoc",
      docPath: "https://docs.cloudbase.net/quick-start/index",
    });

    // 站点把 markdown 放在 `<页面路径>.md`；旧规则拼的 `/index.md` 会拿到 HTML 兜底页。
    // 官方文档站的完整地址会被剥成站内路径再交给 SDK —— fetch 目标恒为首方基址，调用方
    // 无法指定主机。回显给调用方的 docPath 仍是他传进来的原串。
    expect(readDoc).toHaveBeenCalledWith("/quick-start.md");
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      success: true,
      data: {
        action: "readDoc",
        docPath: "https://docs.cloudbase.net/quick-start/index",
        markdownPath: "/quick-start.md",
        content: "# 快速开始\n正文",
      },
    });
  });

  it("readDoc should turn an HTML shell response into an explicit failure", async () => {
    const { server, tools } = createMockServer();
    const readDoc = vi
      .fn()
      .mockResolvedValue(
        '<!doctype html><html lang="zh-Hans"><head><title>云开发</title></head></html>',
      );

    mockCreateCloudBaseManagerWithOptions.mockReturnValue({ docs: { readDoc } });

    await registerRagTools(server);

    const result = await tools.searchKnowledgeBase.handler({
      mode: "docs",
      action: "readDoc",
      docPath: "https://docs.cloudbase.net/http-api/pgdb/update-records#step-1",
    });

    const body = JSON.parse(result.content[0].text);
    expect(body.success).toBe(false);
    // 报错要指出实际请求的 markdown 地址，并给出可抓取的网页版地址作为退路。
    expect(body.message).toContain("update-records.md#step-1");
    expect(body.message).toContain(
      "https://docs.cloudbase.net/http-api/pgdb/update-records#step-1",
    );
  });

  it("searchKnowledgeBase should avoid empty enums when dynamic catalogs are unavailable", async () => {
    const originalFetch = globalThis.fetch;
    const realFs = await vi.importActual<typeof import("fs/promises")>(
      "fs/promises",
    );
    const missingSkillRoots = [
      `${path.sep}.generated${path.sep}compat-config${path.sep}.agents${path.sep}skills`,
      `${path.sep}.generated${path.sep}compat-config${path.sep}.claude${path.sep}skills`,
      `${path.sep}.generated${path.sep}compat-config${path.sep}.codebuddy${path.sep}skills`,
      `${path.sep}config${path.sep}source${path.sep}skills`,
      `${path.sep}.cloudbase-mcp${path.sep}web-template${path.sep}.agents${path.sep}skills`,
      `${path.sep}.cloudbase-mcp${path.sep}web-template${path.sep}.claude${path.sep}skills`,
    ];

    vi.resetModules();
    vi.doMock("lockfile", () => {
      const lock = vi.fn((lockPath: string, optionsOrCallback: unknown, maybeCallback?: (error: Error | null) => void) => {
        const callback =
          typeof optionsOrCallback === "function"
            ? optionsOrCallback as (error: Error | null) => void
            : maybeCallback;
        callback?.(null);
      });
      const unlock = vi.fn((lockPath: string, callback?: (error: Error | null) => void) => {
        callback?.(null);
      });

      return {
        default: { lock, unlock },
        lock,
        unlock,
      };
    });
    vi.doMock("fs/promises", () => ({
      ...realFs,
      readFile: vi.fn(
        async (
          filePath: Parameters<typeof realFs.readFile>[0],
          options?: Parameters<typeof realFs.readFile>[1],
        ) => {
          if (String(filePath).endsWith("cache-meta.json")) {
            throw new Error("cache miss");
          }
          return realFs.readFile(filePath, options);
        },
      ),
      stat: vi.fn(async (filePath: Parameters<typeof realFs.stat>[0]) => {
        const targetPath = String(filePath);
        if (missingSkillRoots.some((segment) => targetPath.includes(segment))) {
          throw new Error("missing skill root");
        }
        return realFs.stat(filePath);
      }),
      mkdir: vi.fn(
        async (
          filePath: Parameters<typeof realFs.mkdir>[0],
          options?: Parameters<typeof realFs.mkdir>[1],
        ) => {
          if (String(filePath).includes(`${path.sep}.cloudbase-mcp`)) {
            return undefined;
          }
          return realFs.mkdir(filePath, options);
        },
      ),
    }));

    globalThis.fetch = vi.fn().mockRejectedValue(new Error("offline")) as typeof fetch;

    try {
      const { registerRagTools: isolatedRegisterRagTools } = await import("./rag.js");
      const { server, tools } = createMockServer();

      await isolatedRegisterRagTools(server);

      expect(
        tools.searchKnowledgeBase.meta.inputSchema.skillName.unwrap().safeParse("auth-tool-cloudbase").success,
      ).toBe(true);
      expect(
        tools.searchKnowledgeBase.meta.inputSchema.apiName.unwrap().safeParse("functions").success,
      ).toBe(true);
      expect(tools.searchKnowledgeBase.meta.inputSchema.skillName.description).toContain(
        "当前暂时无法枚举可选值",
      );
    } finally {
      globalThis.fetch = originalFetch;
      vi.doUnmock("fs/promises");
      vi.doUnmock("lockfile");
      vi.resetModules();
    }
  });

  it("searchKnowledgeBase skill/openapi modes return remote URLs instead of local paths in cloud mode", async () => {
    const originalFetch = globalThis.fetch;
    const previousCloudMode = process.env.CLOUDBASE_MCP_CLOUD_MODE;
    process.env.CLOUDBASE_MCP_CLOUD_MODE = "true";
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("offline")) as typeof fetch;

    try {
      const { server, tools } = createMockServer();
      await registerRagTools(server);

      const openapiResult = await tools.searchKnowledgeBase.handler({
        mode: "openapi",
        apiName: "nosql",
      });
      const openapiText = openapiResult.content[0].text;
      expect(openapiText).toContain(
        "https://docs.cloudbase.net/openapi/nosql.v1.openapi.yaml",
      );
      expect(openapiText).not.toContain("Path:");
      expect(openapiText).not.toContain(".cloudbase-mcp");

      // Skill enumeration may be unavailable offline; either way the response
      // must point at the remote SKILL.md URL instead of a server-local path.
      // Use a name that can never be enumerated so the assertion is stable.
      const skillResult = await tools.searchKnowledgeBase.handler({
        mode: "skill",
        skillName: "__missing-skill__",
      });
      const skillText = skillResult.content[0].text;
      expect(skillText).toContain(
        "https://cnb.cool/tencent/cloud/cloudbase/cloudbase-skills/-/git/raw/main/skills/cloudbase/references/__missing-skill__/SKILL.md",
      );
      // 本地绝对路径提示必须缺失（断言按词典键构造，避免绑定具体语言）
      expect(skillText).not.toContain(
        t("rag.skillLocal", { path: "__SENTINEL__", content: "" }).split("__SENTINEL__")[0],
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (previousCloudMode === undefined) {
        delete process.env.CLOUDBASE_MCP_CLOUD_MODE;
      } else {
        process.env.CLOUDBASE_MCP_CLOUD_MODE = previousCloudMode;
      }
    }
  });
});

describe("searchKnowledgeBase mode=skill remote references", () => {
  const originalFetch = globalThis.fetch;
  const originalArgv1 = process.argv[1];
  const previousCloudMode = process.env.CLOUDBASE_MCP_CLOUD_MODE;
  let tempDirs: string[] = [];

  async function createFakeSkillHome(skillName: string) {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "rag-remote-skill-"));
    tempDirs.push(home);

    const skillDir = path.join(
      home,
      ".cloudbase-mcp",
      "web-template",
      ".claude",
      "skills",
      skillName,
    );
    await fs.mkdir(path.join(skillDir, "references", "nested"), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        `name: ${skillName}`,
        "description: fake skill used by rag remote-reference tests",
        "---",
        "",
        "# Fake Skill",
        "",
        "See [guide](references/guide.md) and [sibling](../sibling-skill/SKILL.md).",
        "Escape [outside](../../outside.md) stays relative.",
        "",
        "```ts",
        "// [must-not-rewrite](references/inside.md)",
        "```",
        "",
        "Keep [absolute](https://example.com/x.md) and [anchor](#section).",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(skillDir, "references", "guide.md"),
      "# Guide\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(skillDir, "references", "nested", "deep.md"),
      "# Deep\n",
      "utf8",
    );

    // 有效缓存：让 downloadResources 走快速路径，测试不触发网络下载
    await fs.writeFile(
      path.join(home, ".cloudbase-mcp", "cache-meta.json"),
      JSON.stringify({ timestamp: Date.now() }),
      "utf8",
    );

    return { home, skillDir };
  }

  function mockFetchByStatus(status: number) {
    globalThis.fetch = vi.fn(async (input: unknown) => {
      if (String(input).startsWith(SKILL_REMOTE_BASE_URL)) {
        return { status } as unknown as Response;
      }
      throw new Error("offline");
    }) as unknown as typeof fetch;
  }

  async function registerInFakeHome(home: string) {
    skillTestState.home = home;
    // Isolate the repo-root lookup from the real checkout so the fake home
    // cache is the only skill source in these tests.
    const fakeCli = path.join(home, "mcp", "dist", "cli.cjs");
    await fs.mkdir(path.dirname(fakeCli), { recursive: true });
    process.argv[1] = fakeCli;
    vi.resetModules();
    const { registerRagTools: isolatedRegisterRagTools } = await import(
      "./rag.js"
    );
    const { server, tools } = createMockServer();
    await isolatedRegisterRagTools(server);
    return tools;
  }

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    process.argv[1] = originalArgv1;
    if (previousCloudMode === undefined) {
      delete process.env.CLOUDBASE_MCP_CLOUD_MODE;
    } else {
      process.env.CLOUDBASE_MCP_CLOUD_MODE = previousCloudMode;
    }
    skillTestState.home = "";
    vi.resetModules();
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  it("uses the live all-in-one skills repo and builds raw urls per skill", () => {
    expect(SKILL_REMOTE_BASE_URL).toBe(
      "https://cnb.cool/tencent/cloud/cloudbase/cloudbase-skills/-/git/raw/main/skills/cloudbase/references",
    );
    expect(
      buildSkillRawUrl("cloudrun-development", "references/vpc-and-database.md"),
    ).toBe(
      `${SKILL_REMOTE_BASE_URL}/cloudrun-development/references/vpc-and-database.md`,
    );
  });

  it("collects every markdown file recursively with SKILL.md first", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rag-skill-md-"));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, "references", "rules"), { recursive: true });
    await fs.writeFile(path.join(dir, "SKILL.md"), "", "utf8");
    await fs.writeFile(path.join(dir, "checklist.md"), "", "utf8");
    await fs.writeFile(path.join(dir, "references", "rules", "A.md"), "", "utf8");
    await fs.writeFile(path.join(dir, "notes.txt"), "", "utf8");

    await expect(collectSkillMarkdownFiles(dir)).resolves.toEqual([
      "SKILL.md",
      "checklist.md",
      "references/rules/A.md",
    ]);
  });

  it("rewrites fence-outside relative links only and preserves anchors", () => {
    const input = [
      "[a](references/x.md#sec)",
      "[abs](https://example.com/y.md)",
      "[root](/root.md)",
      "[anchor](#only)",
      "[sibling](../sibling-skill/SKILL.md)",
      "[escape](../../outside.md)",
      "```",
      "[inside](references/y.md)",
      "```",
      "[after](checklist.md)",
    ].join("\n");

    const output = rewriteRelativeLinks(input, "myskill");

    expect(output).toContain(
      `[a](${SKILL_REMOTE_BASE_URL}/myskill/references/x.md#sec)`,
    );
    expect(output).toContain("[abs](https://example.com/y.md)");
    expect(output).toContain("[root](/root.md)");
    expect(output).toContain("[anchor](#only)");
    expect(output).toContain(
      `[sibling](${SKILL_REMOTE_BASE_URL}/sibling-skill/SKILL.md)`,
    );
    expect(output).toContain("[escape](../../outside.md)");
    expect(output).toContain("[inside](references/y.md)");
    expect(output).toContain(
      `[after](${SKILL_REMOTE_BASE_URL}/myskill/checklist.md)`,
    );
  });

  it("returns the full remote md address list and rewritten body when the mirror exists", async () => {
    process.env.CLOUDBASE_MCP_CLOUD_MODE = "true";
    const { home } = await createFakeSkillHome("myskill");
    mockFetchByStatus(200);

    const tools = await registerInFakeHome(home);
    const result = await tools.searchKnowledgeBase.handler({
      mode: "skill",
      skillName: "myskill",
    });
    const text = result.content[0].text;

    expect(text).toContain(`${SKILL_REMOTE_BASE_URL}/myskill/SKILL.md`);
    expect(text).toContain(
      `${SKILL_REMOTE_BASE_URL}/myskill/references/guide.md`,
    );
    expect(text).toContain(
      `${SKILL_REMOTE_BASE_URL}/myskill/references/nested/deep.md`,
    );
    expect(text).toContain(
      `](${SKILL_REMOTE_BASE_URL}/myskill/references/guide.md)`,
    );
    expect(text).toContain(
      `](${SKILL_REMOTE_BASE_URL}/sibling-skill/SKILL.md)`,
    );
    expect(text).toContain("[must-not-rewrite](references/inside.md)");
    expect(text).not.toContain(
      `](${SKILL_REMOTE_BASE_URL}/myskill/references/inside.md)`,
    );
    expect(text).not.toContain(
      t("rag.skillLocal", { path: "__SENTINEL__", content: "" }).split("__SENTINEL__")[0],
    );
  });

  it("falls back to inline content without dead links when the mirror is missing", async () => {
    process.env.CLOUDBASE_MCP_CLOUD_MODE = "true";
    const { home } = await createFakeSkillHome("local-only-skill");
    mockFetchByStatus(404);

    const tools = await registerInFakeHome(home);
    const result = await tools.searchKnowledgeBase.handler({
      mode: "skill",
      skillName: "local-only-skill",
    });
    const text = result.content[0].text;

    expect(text).toContain(
      t("rag.skillRemoteMissing", { skillName: "local-only-skill" }),
    );
    expect(text).not.toContain(SKILL_REMOTE_BASE_URL);
    expect(text).toContain(t("rag.skillContentHeading", { body: "" }).trim());
    expect(text).toContain("](references/guide.md)");
  });

  it("points unknown skill names at the remote hint instead of throwing", async () => {
    process.env.CLOUDBASE_MCP_CLOUD_MODE = "true";
    const { home } = await createFakeSkillHome("myskill");
    mockFetchByStatus(200);

    const tools = await registerInFakeHome(home);
    const result = await tools.searchKnowledgeBase.handler({
      mode: "skill",
      skillName: "ghost-skill",
    });
    const text = result.content[0].text;

    expect(text).toContain(
      t("rag.skillNotFound", {
        skillName: "ghost-skill",
        available: "myskill",
        remoteHint: "",
      }).trim(),
    );
    expect(text).toContain(`${SKILL_REMOTE_BASE_URL}/ghost-skill/SKILL.md`);
  });

  it("resolves a skill whose name also appears in the skills root path", async () => {
    process.env.CLOUDBASE_MCP_CLOUD_MODE = "true";
    const { home } = await createFakeSkillHome("aa-first-skill");
    const skillsRoot = path.join(
      home,
      ".cloudbase-mcp",
      "web-template",
      ".claude",
      "skills",
    );
    const mcpSkillDir = path.join(skillsRoot, "cloudbase-mcp");
    await fs.mkdir(mcpSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(mcpSkillDir, "SKILL.md"),
      [
        "---",
        "name: cloudbase-mcp",
        "description: guide for connecting the MCP server",
        "---",
        "",
        "# CloudBase MCP reference",
      ].join("\n"),
      "utf8",
    );
    mockFetchByStatus(200);

    const tools = await registerInFakeHome(home);
    const options: string[] =
      tools.searchKnowledgeBase.meta.inputSchema.skillName.unwrap().options;
    expect(options).toContain("cloudbase-mcp");
    expect(options[0]).not.toBe("cloudbase-mcp");

    const result = await tools.searchKnowledgeBase.handler({
      mode: "skill",
      skillName: "cloudbase-mcp",
    });
    const text = result.content[0].text;

    expect(text).toContain(`${SKILL_REMOTE_BASE_URL}/cloudbase-mcp/SKILL.md`);
    expect(text).toContain("# CloudBase MCP reference");
    expect(text).not.toContain("# Fake Skill");
  });

  it("keeps a retired skill out of the enum and never serves its cached body", async () => {
    const { home, skillDir } = await createFakeSkillHome("cloudbase-agent");
    const skillsRoot = path.dirname(skillDir);
    await fs.mkdir(path.join(skillsRoot, "live-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsRoot, "live-skill", "SKILL.md"),
      "---\nname: live-skill\ndescription: still published\n---\n# Live\n",
      "utf8",
    );
    mockFetchByStatus(404);

    const tools = await registerInFakeHome(home);
    const options: string[] =
      tools.searchKnowledgeBase.meta.inputSchema.skillName.unwrap().options ?? [];
    expect(options).toContain("live-skill");
    expect(options).not.toContain("cloudbase-agent");

    const result = await tools.searchKnowledgeBase.handler({
      mode: "skill",
      skillName: "cloudbase-agent",
    });
    const text = result.content[0].text;

    expect(text).toContain(
      t("rag.skillRetired", { skillName: "cloudbase-agent" }).trim(),
    );
    expect(text).not.toContain("# Fake Skill");
    expect(text).not.toContain(SKILL_REMOTE_BASE_URL);
    expect(text).not.toContain(".cloudbase-mcp");
  });

  it("skips a retired skill directory even when its front matter name changed", async () => {
    const { home, skillDir } = await createFakeSkillHome("cloudbase-agent");
    const skillsRoot = path.dirname(skillDir);
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: agent-legacy-alias\ndescription: stale copy\n---\n# Stale\n",
      "utf8",
    );
    await fs.mkdir(path.join(skillsRoot, "live-skill"), { recursive: true });
    await fs.writeFile(
      path.join(skillsRoot, "live-skill", "SKILL.md"),
      "---\nname: live-skill\ndescription: still published\n---\n# Live\n",
      "utf8",
    );

    skillTestState.home = home;
    vi.resetModules();
    const { loadSkillIndex: isolatedLoadSkillIndex } = await import("./rag.js");
    const names = (await isolatedLoadSkillIndex([skillsRoot])).map((item) => item.name);
    expect(names).toContain("live-skill");
    expect(names).not.toContain("agent-legacy-alias");
    expect(names).not.toContain("cloudbase-agent");
  });
});

describe("CloudBase docs markdown addressing", () => {
  // 站点规则：markdown 在 `<页面路径>.md`；`<路径>/index.md` 一律落到 SPA 兜底页。
  it.each([
    [
      "裸页面路径加 .md",
      "https://docs.cloudbase.net/quick-start/create-env",
      "https://docs.cloudbase.net/quick-start/create-env.md",
    ],
    [
      "相对路径同样处理",
      "quick-start/create-env",
      "quick-start/create-env.md",
    ],
    [
      "index 型页面去掉 /index 再加 .md",
      "https://docs.cloudbase.net/quick-start/index",
      "https://docs.cloudbase.net/quick-start.md",
    ],
    [
      "旧文档里的 /index.md 写法还原后重拼",
      "https://docs.cloudbase.net/integration/introduce/index.md",
      "https://docs.cloudbase.net/integration/introduce.md",
    ],
    [
      "已是 .md 的路径原样透传（避免重复加后缀）",
      "https://docs.cloudbase.net/quick-start/create-env.md",
      "https://docs.cloudbase.net/quick-start/create-env.md",
    ],
    [
      "结尾斜杠先归一化",
      "https://docs.cloudbase.net/quick-start/create-env/",
      "https://docs.cloudbase.net/quick-start/create-env.md",
    ],
    [
      "保留锚点",
      "https://docs.cloudbase.net/quick-start/create-env#step-2",
      "https://docs.cloudbase.net/quick-start/create-env.md#step-2",
    ],
    [
      "index 型路径带锚点",
      "https://docs.cloudbase.net/faq/index#billing",
      "https://docs.cloudbase.net/faq.md#billing",
    ],
    ["首尾空白先裁剪", "  quick-start/create-env  ", "quick-start/create-env.md"],
  ])("%s", (_label, input, expected) => {
    expect(resolveDocsMarkdownPath(input)).toBe(expected);
  });

  it.each([
    ["doctype 开头的兜底页", "<!doctype html>\n<html>", true],
    ["无 doctype 的 html 标签", '<html lang="zh-Hans">', true],
    ["带 BOM 的兜底页", "\uFEFF<!DOCTYPE html><html>", true],
    ["markdown 正文", "# 快速开始\n正文", false],
    ["带 front matter 的 markdown", "---\ntitle: x\n---\n# 标题", false],
    ["以 import 开头的 mdx 源文", "import Tabs from '@theme/Tabs';", false],
    ["空字符串", "", false],
  ])("isDocsHtmlFallback: %s", (_label, content, expected) => {
    expect(isDocsHtmlFallback(content)).toBe(expected);
  });
});

describe("hosted resource download and skill index", () => {
  let home = "";
  const originalTtl = process.env.CLOUDBASE_MCP_CACHE_TTL_MS;
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "rag-hosted-"));
    skillTestState.home = home;
    __resetResourceDownloadStateForTests();
    delete process.env.CLOUDBASE_MCP_CACHE_TTL_MS;
  });

  afterEach(() => {
    skillTestState.home = "";
    fsTestState.failRmWhen = null;
    fsTestState.failLeftoverScan = false;
    __resetResourceDownloadStateForTests();
    __setBeforeDirectorySwapForTests(null);
    globalThis.fetch = originalFetch;
    if (originalTtl === undefined) {
      delete process.env.CLOUDBASE_MCP_CACHE_TTL_MS;
    } else {
      process.env.CLOUDBASE_MCP_CACHE_TTL_MS = originalTtl;
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function writeSkill(root: string): Promise<string> {
    const skillFile = path.join(root, "demo", "SKILL.md");
    await fs.mkdir(path.dirname(skillFile), { recursive: true });
    await fs.writeFile(
      skillFile,
      "---\ndescription: demo skill for the index\n---\n# Demo\n",
      "utf8",
    );
    return skillFile;
  }

  async function rewriteDescription(skillFile: string, description: string): Promise<void> {
    await fs.writeFile(
      skillFile,
      `---\ndescription: ${description}\n---\n# Demo\n`,
      "utf8",
    );
  }

  async function zipWithMarker(marker: string): Promise<ArrayBuffer> {
    const { default: AdmZip } = await import("adm-zip");
    const zip = new AdmZip();
    zip.addFile("marker.txt", Buffer.from(marker));
    const bytes = zip.toBuffer();
    return bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
  }

  function mockTemplateFetch(bytes: ArrayBuffer): void {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => bytes,
      text: async () => "",
    })) as unknown as typeof fetch;
  }

  it("names a root-level SKILL.md from its front matter instead of the directory", async () => {
    const root = path.join(home, "skills");
    const skillFile = await writeSkill(root);
    // All-in-one 索引的形态：一份 SKILL.md 直接躺在搜索根里，没有自己的目录
    const rootIndexFile = path.join(root, "SKILL.md");
    await fs.writeFile(
      rootIndexFile,
      "---\nname: cloudbase-all-in-one\ndescription: all-in-one index\n---\n",
      "utf8",
    );

    const skills = await loadSkillIndex([root]);

    expect(skills).toEqual([
      {
        name: "cloudbase-all-in-one",
        description: "all-in-one index",
        absolutePath: rootIndexFile,
      },
      { name: "demo", description: "demo skill for the index", absolutePath: skillFile },
    ]);
    // 旧实现按「SKILL.md 的父目录名」取名，根目录那份会变成 "skills"
    expect(skills.map((skill) => skill.name)).not.toContain("skills");
  });

  it("skips a root-level SKILL.md that declares no name", async () => {
    const root = path.join(home, "skills");
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(root, "SKILL.md"),
      "---\ndescription: unnamed index\n---\n",
      "utf8",
    );

    // 根目录里没有可用的目录名，frontmatter 也不给名字 ⇒ 不收（而不是收成 "skills"）
    expect(await loadSkillIndex([root])).toEqual([]);
  });

  it("does not re-read SKILL.md while the memo is fresh", async () => {
    const root = path.join(home, "skills");
    const skillFile = await writeSkill(root);

    const first = await loadSkillIndex([root]);
    expect(first).toEqual([
      { name: "demo", description: "demo skill for the index", absolutePath: skillFile },
    ]);

    await rewriteDescription(skillFile, "changed skill");
    expect(await loadSkillIndex([root])).toEqual(first);
  });

  it("rebuilds the skill index after TTL expiry", async () => {
    process.env.CLOUDBASE_MCP_CACHE_TTL_MS = "20";
    const root = path.join(home, "skills");
    const skillFile = await writeSkill(root);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-08T00:00:00Z"));

    await loadSkillIndex([root]);
    await rewriteDescription(skillFile, "changed skill");
    vi.advanceTimersByTime(21);
    expect(await loadSkillIndex([root])).toEqual([
      { name: "demo", description: "changed skill", absolutePath: skillFile },
    ]);
  });

  it("disables the skill index memo when the cache TTL is 0", async () => {
    process.env.CLOUDBASE_MCP_CACHE_TTL_MS = "0";
    expect(getCacheTtlMs()).toBe(0);
    const root = path.join(home, "skills");
    const skillFile = await writeSkill(root);

    await loadSkillIndex([root]);
    await rewriteDescription(skillFile, "changed skill");
    expect(await loadSkillIndex([root])).toEqual([
      { name: "demo", description: "changed skill", absolutePath: skillFile },
    ]);
  });

  it("invalidates the skill index when the resource cache is updated", async () => {
    const root = path.join(home, "skills");
    const skillFile = await writeSkill(root);
    await loadSkillIndex([root]);
    await rewriteDescription(skillFile, "changed skill");

    await __updateResourceCacheForTests();
    expect(await loadSkillIndex([root])).toEqual([
      { name: "demo", description: "changed skill", absolutePath: skillFile },
    ]);
  });

  it("uses an existing template directory when the download times out, then backs off for 60s", async () => {
    const template = path.join(home, ".cloudbase-mcp", "web-template");
    await fs.mkdir(template, { recursive: true });
    await fs.writeFile(path.join(template, "marker.txt"), "keep", "utf8");
    __setResourceDownloadTimeoutForTests(30);

    let fetches = 0;
    globalThis.fetch = vi.fn((_url: string, init?: RequestInit) => {
      fetches += 1;
      return new Promise((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" }));
        if (init?.signal?.aborted) {
          abort();
          return;
        }
        init?.signal?.addEventListener("abort", abort, { once: true });
      });
    }) as unknown as typeof fetch;

    await warmupHostedResources();
    expect(fetches).toBe(1);
    await fs.access(path.join(template, "marker.txt"));

    await warmupHostedResources();
    expect(fetches).toBe(1);

    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + RESOURCE_DOWNLOAD_FAILURE_BACKOFF_MS + 5);
    await warmupHostedResources();
    expect(fetches).toBe(2);
    await fs.access(path.join(template, "marker.txt"));
  });

  it("does not fetch again during the 60s backoff when nothing is cached", async () => {
    __setResourceDownloadTimeoutForTests(20);
    let fetches = 0;
    globalThis.fetch = vi.fn((_url: string, init?: RequestInit) => {
      fetches += 1;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }));
        }, { once: true });
      });
    }) as unknown as typeof fetch;

    await expect(warmupHostedResources()).rejects.toThrow();
    await expect(warmupHostedResources()).rejects.toThrow();
    expect(fetches).toBe(1);
  });

  it("cloud-mode lock recheck reuses the template download without an openapi directory", async () => {
    const base = path.join(home, ".cloudbase-mcp");
    await fs.mkdir(path.join(base, "web-template"), { recursive: true });
    await fs.writeFile(
      path.join(base, "cache-meta.json"),
      JSON.stringify({ timestamp: Date.now() }),
      "utf8",
    );
    let fetches = 0;
    globalThis.fetch = vi.fn(async () => {
      fetches += 1;
      throw new Error("should not fetch");
    }) as unknown as typeof fetch;

    __skipFreshCacheChecksForTests(1);

    let release: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      release = resolve;
    });
    let secondFetchesAtJoin = -1;
    const pending = warmupHostedResources().finally(() => release?.());
    const joined = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      secondFetchesAtJoin = fetches;
      return warmupHostedResources();
    })();
    await Promise.all([pending, joined, started]);
    expect(fetches).toBe(0);
    expect(secondFetchesAtJoin).toBe(0);
  });

  it("does not expose an empty skill list while the template directory is being replaced", async () => {
    const skillRoot = path.join(home, ".cloudbase-mcp", "web-template", ".claude", "skills");
    await writeSkill(skillRoot);
    const indexed = await loadSkillIndex([skillRoot]);
    expect(indexed.length).toBeGreaterThan(0);

    let seen = 0;
    __setBeforeDirectorySwapForTests(async () => {
      const during = await loadSkillIndex([skillRoot]);
      seen = during.length;
    });

    const { default: AdmZip } = await import("adm-zip");
    const zip = new AdmZip();
    zip.addFile("marker.txt", Buffer.from("next"));
    const bytes = zip.toBuffer();
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      text: async () => "",
    })) as unknown as typeof fetch;

    await warmupHostedResources();
    expect(seen).toBeGreaterThan(0);
  });

  it("refreshes cache meta when the old template cannot be removed", async () => {
    const base = path.join(home, ".cloudbase-mcp");
    const template = path.join(base, "web-template");
    await fs.mkdir(template, { recursive: true });
    await fs.writeFile(path.join(template, "marker.txt"), "old", "utf8");
    fsTestState.failRmWhen = "web-template.replacing";
    mockTemplateFetch(await zipWithMarker("next"));
    const fetchMock = vi.mocked(globalThis.fetch);

    await warmupHostedResources();
    expect(await fs.readFile(path.join(template, "marker.txt"), "utf8")).toBe("next");
    const meta = JSON.parse(await fs.readFile(path.join(base, "cache-meta.json"), "utf8"));
    expect(Date.now() - meta.timestamp).toBeLessThan(60_000);

    // 缓存新鲜度已落盘，60s 失败退避就不会再驱动一次下载
    await warmupHostedResources();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const dirs = (await fs.readdir(base, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(dirs.filter((name) => name.startsWith("web-template.replacing"))).toEqual([
      "web-template.replacing",
    ]);
    expect(dirs.some((name) => /^web-template\.(replacing|staging)-/.test(name))).toBe(false);
  });

  it("reclaims timestamped swap leftovers and keeps one backup slot", async () => {
    const base = path.join(home, ".cloudbase-mcp");
    const template = path.join(base, "web-template");
    await fs.mkdir(template, { recursive: true });
    await fs.writeFile(path.join(template, "marker.txt"), "old", "utf8");
    for (const name of [
      "web-template.replacing-123-1700000000000-abc",
      "web-template.replacing-456-1700000000001-def",
      "web-template.replacing-789-1700000000002-ghi",
      "web-template.staging-123-1700000000003-jkl",
      "web-template.staging-456-1700000000004-mno",
    ]) {
      await fs.mkdir(path.join(base, name), { recursive: true });
      await fs.writeFile(path.join(base, name, "marker.txt"), "old", "utf8");
    }
    mockTemplateFetch(await zipWithMarker("next"));
    const fetchMock = vi.mocked(globalThis.fetch);

    await warmupHostedResources();
    expect(await fs.readFile(path.join(template, "marker.txt"), "utf8")).toBe("next");

    // 再触发一次完整下载，验证不再产生新的时间戳目录
    await fs.rm(path.join(base, "cache-meta.json"));
    await warmupHostedResources();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const dirs = (await fs.readdir(base, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(dirs.filter((name) => /^web-template\.(replacing|staging)/.test(name))).toEqual([]);
    expect(dirs).toContain("web-template");
  });

  it("keeps leftover count flat and still updates template when removing the backup always fails", async () => {
    const base = path.join(home, ".cloudbase-mcp");
    const template = path.join(base, "web-template");
    await fs.mkdir(template, { recursive: true });
    await fs.writeFile(path.join(template, "marker.txt"), "old", "utf8");
    fsTestState.failRmWhen = "web-template.replacing";

    mockTemplateFetch(await zipWithMarker("v1"));
    await warmupHostedResources();
    expect(await fs.readFile(path.join(template, "marker.txt"), "utf8")).toBe("v1");

    // 模拟 1 小时 TTL 过期后再次下载：即便旧 web-template.replacing 持续 EPERM 无法删除，
    // 新版本仍应成功落盘并刷新 cache-meta.json，且不会再进入 60s 退避循环。
    await fs.rm(path.join(base, "cache-meta.json"));
    mockTemplateFetch(await zipWithMarker("v2"));
    const fetchMock = vi.mocked(globalThis.fetch);
    await warmupHostedResources();
    expect(await fs.readFile(path.join(template, "marker.txt"), "utf8")).toBe("v2");
    const meta = JSON.parse(await fs.readFile(path.join(base, "cache-meta.json"), "utf8"));
    expect(Date.now() - meta.timestamp).toBeLessThan(60_000);

    // 缓存已刷新，紧接着的预热不应再发起网络下载
    await warmupHostedResources();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const dirs = (await fs.readdir(base, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(dirs.filter((name) => name.startsWith("web-template.replacing"))).toEqual([
      "web-template.replacing",
    ]);
    expect(dirs.some((name) => /^web-template\.(replacing|staging)-/.test(name))).toBe(false);
  });

  it("refuses to extract into a dirty staging directory that cannot be cleared", async () => {
    const base = path.join(home, ".cloudbase-mcp");
    const template = path.join(base, "web-template");
    const staging = path.join(base, "web-template.staging");
    await fs.mkdir(template, { recursive: true });
    await fs.writeFile(path.join(template, "marker.txt"), "clean-old", "utf8");
    await fs.mkdir(staging, { recursive: true });
    await fs.writeFile(path.join(staging, "stale.txt"), "dirty", "utf8");
    fsTestState.failRmWhen = "web-template.staging";
    mockTemplateFetch(await zipWithMarker("next"));
    const fetchMock = vi.mocked(globalThis.fetch);

    await warmupHostedResources();
    // 清理 staging 失败时在拉 zip 之前即早停，保留干净旧模板而不混入脏文件
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(template, "marker.txt"), "utf8")).toBe("clean-old");
    await expect(fs.access(path.join(template, "stale.txt"))).rejects.toThrow();
  });

  it("keeps the download successful when the leftover scan itself fails", async () => {
    const base = path.join(home, ".cloudbase-mcp");
    const template = path.join(base, "web-template");
    await fs.mkdir(template, { recursive: true });
    await fs.writeFile(path.join(template, "marker.txt"), "old", "utf8");
    fsTestState.failLeftoverScan = true;
    mockTemplateFetch(await zipWithMarker("next"));
    const fetchMock = vi.mocked(globalThis.fetch);

    await warmupHostedResources();
    expect(await fs.readFile(path.join(template, "marker.txt"), "utf8")).toBe("next");
    const meta = JSON.parse(await fs.readFile(path.join(base, "cache-meta.json"), "utf8"));
    expect(Date.now() - meta.timestamp).toBeLessThan(60_000);

    await warmupHostedResources();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
