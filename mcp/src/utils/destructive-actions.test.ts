import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { t, type MessageKey } from "../i18n/index.js";
import { ALLOWED_SERVICES } from "../tools/capi.js";
import {
    BILLABLE_ACTIONS,
    CAPI_BILLABLE_CALLS,
    CAPI_DESTRUCTIVE_CALLS,
    DESTRUCTIVE_ACTIONS,
    DESTRUCTIVE_EXEMPT_ACTIONS,
    DESTRUCTIVE_NAME_PATTERN,
    capiDestructiveKey,
    destructiveConfirmationKeys,
    resolveDestructiveAction,
    type DestructiveActionSpec,
} from "./destructive-actions.js";

/**
 * 名单漂移守卫。
 *
 * 两类事故必须让测试变红：
 *   1. 名单里写了**已经不存在**的 `工具名.action`（改名/下掉后确认静默失效）；
 *   2. 新增了名字像破坏性的 action，却既没登记、也没写进带理由的豁免表
 *      （"看起来有人管、其实没人管"是这类护栏最常见的失败方式）。
 *
 * `scripts/tools.json` 是已注册工具的权威清单（同 cloud-incompatible-tools.test.ts 的口径）。
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TOOLS_JSON_PATH = path.resolve(__dirname, "../../../scripts/tools.json");

type ToolsJson = {
    tools?: Array<{
        name?: string;
        inputSchema?: { properties?: { action?: { enum?: string[] } } };
    }>;
};

function loadTools(): Map<string, Set<string>> {
    const parsed = JSON.parse(fs.readFileSync(TOOLS_JSON_PATH, "utf-8")) as ToolsJson;
    const map = new Map<string, Set<string>>();
    for (const tool of parsed.tools ?? []) {
        if (typeof tool.name !== "string" || tool.name.length === 0) {
            continue;
        }
        const actions = tool.inputSchema?.properties?.action?.enum ?? [];
        map.set(tool.name, new Set(actions));
    }
    return map;
}

/** 所有名字像破坏性的 action，形如 `工具名.action` */
function collectDestructiveCandidates(tools: Map<string, Set<string>>): string[] {
    const candidates: string[] = [];
    for (const [toolName, actions] of tools) {
        for (const action of actions) {
            if (DESTRUCTIVE_NAME_PATTERN.test(action)) {
                candidates.push(`${toolName}.${action}`);
            }
        }
    }
    return candidates.sort();
}

describe("破坏性动作名单与工具面保持同步", () => {
    const tools = loadTools();
    const candidates = collectDestructiveCandidates(tools);

    it("有一份可校验的工具清单", () => {
        expect(tools.size).toBeGreaterThan(0);
        expect(candidates.length).toBeGreaterThan(0);
    });

    it("名单里的每个 key 都对应真实存在的 action", () => {
        const orphans = Object.keys(DESTRUCTIVE_ACTIONS).filter((key) => {
            const dot = key.indexOf(".");
            if (dot <= 0) {
                return true;
            }
            const toolName = key.slice(0, dot);
            const action = key.slice(dot + 1);
            return !tools.get(toolName)?.has(action);
        });
        expect(
            orphans,
            `这些 key 在 scripts/tools.json 里找不到对应的 工具.action（改名或下掉后确认会静默失效）：${orphans.join(", ")}`,
        ).toEqual([]);
    });

    it("billable keys correspond to real tool actions", () => {
        const orphans = Object.keys(BILLABLE_ACTIONS).filter((key) => {
            const dot = key.indexOf(".");
            if (dot <= 0) {
                return true;
            }
            const toolName = key.slice(0, dot);
            const action = key.slice(dot + 1);
            return !tools.get(toolName)?.has(action);
        });
        expect(orphans, `billable keys missing from scripts/tools.json: ${orphans.join(", ")}`).toEqual(
            [],
        );
    });

    it("名单里的每个 messageKey 都能在词典里取到，并且要求带上资源名占位", () => {
        for (const [key, spec] of Object.entries(DESTRUCTIVE_ACTIONS)) {
            const text = t(spec.messageKey);
            expect(text, `${key} 的文案取不到（key=${spec.messageKey}）`).not.toBe(spec.messageKey);
            expect(text, `${key} 的文案必须带 {resource} 占位`).toContain("{resource}");
        }
        const overrides = new Set<MessageKey>();
        for (const spec of Object.values(DESTRUCTIVE_ACTIONS)) {
            for (const args of [{}, { isMulti: true }, { dbInstance: { schema: "app" } }]) {
                const override = spec.target(args).messageKey;
                if (override) {
                    overrides.add(override);
                }
            }
        }
        for (const key of overrides) {
            const text = t(key);
            expect(text, `${key} 的文案取不到`).not.toBe(key);
            expect(
                text.includes("{resource}") || text.includes("{envId}"),
                `${key} 的文案必须点名资源或环境`,
            ).toBe(true);
        }
    });

    it("manageAuthUsers.delete is registered for confirmation with a bounded target preview", () => {
        const resolved = resolveDestructiveAction("manageAuthUsers", {
            action: "delete",
            ids: ["user-1", "user-2"],
        });
        expect(resolved?.key).toBe("manageAuthUsers.delete");
        expect(resolved?.spec.messageKey).toBe("confirmation.message.deleteAuthUsers");
        expect(resolved?.spec.target({ ids: ["user-1", "user-2"] })).toMatchObject({
            resource: "user-1, user-2",
            count: 2,
        });
        const many = Array.from({ length: 8 }, (_, index) => `user-${index + 1}`);
        expect(resolved?.spec.target({ ids: many }).resource).toContain("(+3)");
        expect(resolveDestructiveAction("manageAuthUsers", { action: "list" })).toBeUndefined();
    });

    it("名字像破坏性的 action，要么登记、要么带理由豁免，不允许漏掉", () => {
        const uncovered = candidates.filter(
            (key) => !(key in DESTRUCTIVE_ACTIONS) && !(key in DESTRUCTIVE_EXEMPT_ACTIONS),
        );
        expect(
            uncovered,
            `以下 action 名字像破坏性，但既不在 DESTRUCTIVE_ACTIONS、也不在 DESTRUCTIVE_EXEMPT_ACTIONS：` +
                `${uncovered.join(", ")}。要么登记（走确认），要么加进豁免表并写清理由。`,
        ).toEqual([]);
    });

    it("豁免表不允许有僵尸条目，且理由不能为空", () => {
        const stale = Object.keys(DESTRUCTIVE_EXEMPT_ACTIONS).filter(
            (key) => !candidates.includes(key),
        );
        expect(
            stale,
            `这些豁免条目已不再是"名字像破坏性"的 action（工具改名或被移除），请删掉：${stale.join(", ")}`,
        ).toEqual([]);

        const emptyReason = Object.entries(DESTRUCTIVE_EXEMPT_ACTIONS)
            .filter(([, reason]) => typeof reason !== "string" || reason.trim().length < 8)
            .map(([key]) => key);
        expect(emptyReason, `这些豁免条目没写清理由：${emptyReason.join(", ")}`).toEqual([]);
    });

    it("名字不像破坏性的 action 若要进名单，必须带 `when` 谓词或 `alwaysConfirm` 理由（避免名单随手扩张）", () => {
        // 规则细化：名单原本只收"名字就像破坏性"的 action。谓词触发面（SQL 这类同名 action 下
        // 既可能读也可能删的场景）进来后，名字不再必须像破坏性 —— 但**必须**用 `when` 把范围
        // 收窄，否则就是"随手扩名单"。
        // 例外只有一种：副作用与参数无关的 action（例如 enableRealtime 恒下发 Suspend=false），
        // 无法写 `when`（空参必须返回 false），只能用 `alwaysConfirm` 显式声明并写明理由。
        const suspicious = Object.keys(DESTRUCTIVE_ACTIONS).filter((key) => {
            const action = key.slice(key.indexOf(".") + 1);
            if (DESTRUCTIVE_NAME_PATTERN.test(action)) {
                return false;
            }
            const spec = DESTRUCTIVE_ACTIONS[key];
            return !spec.when && !spec.alwaysConfirm;
        });
        expect(
            suspicious,
            `这些 action 名字不像破坏性动作、又没有参数谓词收窄范围，确认前请重新评估：${suspicious.join(", ")}`,
        ).toEqual([]);
    });

    it("`alwaysConfirm` 必须写清理由，且不能与 `when` 同时出现", () => {
        const emptyReason = Object.entries(DESTRUCTIVE_ACTIONS)
            .filter(([, spec]) => spec.alwaysConfirm !== undefined && spec.alwaysConfirm.trim().length < 8)
            .map(([key]) => key);
        expect(emptyReason, `这些 alwaysConfirm 没写清理由：${emptyReason.join(", ")}`).toEqual([]);

        const both = Object.entries(DESTRUCTIVE_ACTIONS)
            .filter(([, spec]) => spec.alwaysConfirm !== undefined && spec.when !== undefined)
            .map(([key]) => key);
        expect(both, `这些条目同时声明了 when 与 alwaysConfirm，语义冲突：${both.join(", ")}`).toEqual([]);
    });

    it("判定链真的读 alwaysConfirm：恒弹由字段驱动，不是「没写 when」隐式生效", () => {
        const list = DESTRUCTIVE_ACTIONS as Record<string, DestructiveActionSpec>;
        const action = "__confirmProbe";
        const key = `managePgDatabase.${action}`;
        const probe: DestructiveActionSpec = {
            messageKey: "confirmation.message.pgRealtimeEnable",
            target: () => ({ resource: "probe" }),
        };

        list[key] = { ...probe };
        try {
            // 名字不像破坏性、又没写 when / alwaysConfirm：不命中
            expect(resolveDestructiveAction("managePgDatabase", { action })).toBeUndefined();

            // 写清理由后恒弹，且与传什么参数无关
            list[key].alwaysConfirm = "副作用与参数无关，每次调用都需要执行前确认";
            for (const args of [{ action }, { action, suspend: false }]) {
                expect(resolveDestructiveAction("managePgDatabase", args)?.key).toBe(key);
            }

            // when 优先：谓词返回 false 时不命中，即使写了恒弹理由
            list[key].when = () => false;
            expect(resolveDestructiveAction("managePgDatabase", { action })).toBeUndefined();
        } finally {
            delete list[key];
        }

        // 真实条目：enableRealtime 恒弹，理由写在名单上
        const realtime = resolveDestructiveAction("managePgDatabase", { action: "enableRealtime" });
        expect(realtime?.key).toBe("managePgDatabase.enableRealtime");
        expect(realtime?.spec.alwaysConfirm?.trim().length).toBeGreaterThan(8);
    });

    it("谓词型条目的 when 必须是纯判定：空参数返回 false，而不是命中", () => {
        for (const [key, spec] of Object.entries(DESTRUCTIVE_ACTIONS)) {
            if (!spec.when) {
                continue;
            }
            expect(spec.when({}), `${key} 的 when({}) 不该命中（没有 SQL 就没有破坏性）`).toBe(false);
        }
    });

    it("target() 取不到字段时返回占位而不是抛错", () => {
        for (const [key, spec] of Object.entries(DESTRUCTIVE_ACTIONS)) {
            expect(() => spec.target({}), `${key} 的 target() 在空参数下抛错了`).not.toThrow();
        }
        expect(DESTRUCTIVE_ACTIONS["manageFunctions.deleteFunction"].target({ functionName: "hello" })).toEqual({
            resource: "hello",
        });
        const deleteDocuments = DESTRUCTIVE_ACTIONS["writeNoSqlDatabaseContent.delete"];
        expect(
            deleteDocuments.target({
                collectionName: "todos",
                documents: [{ a: 1 }, { a: 2 }],
            }),
        ).toEqual({
            resource: "todos",
            messageKey: "confirmation.message.deleteDocumentsOne",
        });
        expect(deleteDocuments.target({ collectionName: "todos", isMulti: true }).messageKey).toBe(
            "confirmation.message.deleteDocumentsQuery",
        );
        expect(DESTRUCTIVE_ACTIONS["manageMysqlDatabase.destroyMySQL"].target({})).toMatchObject({
            messageKey: "confirmation.message.destroyMysqlEnv",
            resource: t("confirmation.message.mysqlThisEnv"),
        });
        expect(
            DESTRUCTIVE_ACTIONS["manageMysqlDatabase.destroyMySQL"].target({
                dbInstance: { instanceId: "mysql-1", schema: "app" },
            }),
        ).toEqual({ resource: "mysql-1" });
    });
});

describe("callCloudApi 只确认已经对上的整资源删除", () => {
    it("名单里的 service 都在 callCloudApi 白名单内，Action 名字本身像删除", () => {
        const allow = new Set<string>(ALLOWED_SERVICES);
        const keys = new Set<string>();
        for (const spec of CAPI_DESTRUCTIVE_CALLS) {
            expect(allow.has(spec.service), spec.service).toBe(true);
            expect(DESTRUCTIVE_NAME_PATTERN.test(spec.action), spec.action).toBe(true);
            const key = capiDestructiveKey(spec.service, spec.action);
            expect(keys.has(key), key).toBe(false);
            keys.add(key);
            expect(() => spec.target({}), `${key} target() threw`).not.toThrow();
        }
    });

    it("专用工具已经确认的删除，改走 callCloudApi 时命中同一条文案", () => {
        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "tcb",
                action: "DeleteFunction",
                params: { FunctionName: "hello", EnvId: "env-abc" },
            }),
        ).toMatchObject({
            key: "callCloudApi.tcb.DeleteFunction",
            spec: { messageKey: "confirmation.message.deleteFunction" },
        });
        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "TCB",
                action: "deletefunction",
                params: { FunctionName: "hello" },
            })?.spec.target({
                service: "TCB",
                action: "deletefunction",
                params: { FunctionName: "hello" },
            }),
        ).toEqual({ resource: "hello" });

        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "scf",
                action: "DeleteFunction",
                params: { FunctionName: "hello" },
            })?.key,
        ).toBe("callCloudApi.scf.DeleteFunction");

        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "tcb",
                action: "DeleteTable",
                params: { TableName: "todos" },
            })?.spec.target({ params: { TableName: "todos" } }),
        ).toEqual({ resource: "todos" });

        const one = resolveDestructiveAction("callCloudApi", {
            service: "tcb",
            action: "DeleteItem",
            params: { TableName: "todos", MgoQuery: "{}" },
        });
        expect(one?.spec.target({ params: { TableName: "todos", MgoQuery: "{}" } })).toEqual({
            resource: "todos",
            messageKey: "confirmation.message.deleteDocumentsOne",
        });
        expect(
            one?.spec.target({ params: { TableName: "todos", MgoIsMulti: true } }).messageKey,
        ).toBe("confirmation.message.deleteDocumentsQuery");

        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "tcb",
                action: "destroyenv",
                params: { EnvId: "env-gone" },
            })?.spec.target({ params: { EnvId: "env-gone" } }),
        ).toEqual({ resource: "env-gone" });
        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "tcb",
                action: "DestroyPlatformEnv",
                params: { EnvId: "env-platform" },
            })?.key,
        ).toBe("callCloudApi.tcb.DestroyPlatformEnv");

        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "tcb",
                action: "DestroyMySQL",
                params: { EnvId: "env-abc" },
            })?.spec.target({}),
        ).toMatchObject({
            messageKey: "confirmation.message.destroyMysqlEnv",
            resource: t("confirmation.message.mysqlThisEnv"),
        });

        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "tcbr",
                action: "DeleteCloudRunServer",
                params: { ServerName: "api" },
            })?.spec.target({ params: { ServerName: "api" } }),
        ).toEqual({ resource: "api" });
    });

    it("删版本但没说删服务时不确认；IsDeleteServer 为 true 时点出服务名", () => {
        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "tcbr",
                action: "DeleteCloudRunVersions",
                params: { SimpleVersions: [{ ServerName: "api", VersionName: "v1" }] },
            }),
        ).toBeUndefined();
        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "tcbr",
                action: "DeleteCloudRunVersions",
                params: {
                    IsDeleteServer: true,
                    SimpleVersions: [
                        { ServerName: "api", VersionName: "v1" },
                        { ServerName: "api", VersionName: "v2" },
                    ],
                },
            })?.spec.target({
                params: {
                    IsDeleteServer: true,
                    SimpleVersions: [
                        { ServerName: "api", VersionName: "v1" },
                        { ServerName: "web", VersionName: "v1" },
                    ],
                },
            }),
        ).toEqual({ resource: "api, web" });
    });

    it("查询和其它产品的删除不因为名字像 Delete 就被确认", () => {
        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "tcb",
                action: "DescribeEnvs",
                params: {},
            }),
        ).toBeUndefined();
        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "cvm",
                action: "TerminateInstances",
                params: { InstanceIds: ["ins-1"] },
            }),
        ).toBeUndefined();
        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "vpc",
                action: "DeleteSecurityGroup",
                params: { SecurityGroupId: "sg-1" },
            }),
        ).toBeUndefined();
    });
});

describe("billable actions reuse the confirmation list", () => {
    it("manageEnv.create and callCloudApi tcb.CreateBranch resolve as billable", () => {
        expect(resolveDestructiveAction("manageEnv", { action: "create", alias: "demo" })).toMatchObject({
            key: "manageEnv.create",
            spec: { billable: true, messageKey: "confirmation.message.billable" },
        });
        expect(
            resolveDestructiveAction("callCloudApi", {
                service: "tcb",
                action: "CreateBranch",
                params: { EnvId: "env-abc", BranchSetting: { BranchName: "feat-a" } },
            }),
        ).toMatchObject({
            key: "callCloudApi.tcb.CreateBranch",
            spec: { billable: true },
        });
        expect(resolveDestructiveAction("manageEnv", { action: "listPackages" })).toBeUndefined();
    });

    it("billable CAPI services are on the callCloudApi allow-list", () => {
        const allow = new Set<string>(ALLOWED_SERVICES);
        for (const spec of CAPI_BILLABLE_CALLS) {
            expect(allow.has(spec.service), spec.service).toBe(true);
            expect(spec.billable).toBe(true);
            expect(() => spec.target({})).not.toThrow();
        }
    });

    it("skip-list keys include billable entries in the shared confirmation key list", () => {
        const keys = destructiveConfirmationKeys();
        expect(keys).toContain("manageEnv.create");
        expect(keys).toContain("callCloudApi.tcb.CreateBranch");
        expect(keys).toContain("manageFunctions.deleteFunction");
    });

    it("billable message copy names resource type, pricing, and billing cycle placeholders", () => {
        const text = t("confirmation.message.billable");
        expect(text).toContain("{resource}");
        expect(text).toContain("{resourceType}");
        expect(text).toContain("{pricing}");
        expect(text).toContain("{billingCycle}");
        expect(t("confirmation.billing.consoleFallback")).toBe("费用以控制台为准");
    });
});
