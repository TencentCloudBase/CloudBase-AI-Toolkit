import { t, type MessageKey } from "../i18n/index.js";
import { getSqlVerb, isDestructiveSql, splitSqlStatements, stripLeadingSqlComments } from "./sql-risk.js";

/**
 * 破坏性动作的**单一真源**。
 *
 * 为什么需要它：MCP 注解（`destructiveHint`）是**工具级**的，而破坏性动作是**工具内的 action** ——
 * `manageFunctions` 里 `queryFunctions`（读）与 `deleteFunction`（删）只能共用一个注解值，
 * 模型与客户端都看不出"这一次调用要删东西"。所以名单必须按 `工具名.action` 单独维护。
 *
 * 三条约束：
 *   1. **只放"执行前确认"的触发面**，不放"值得记一笔"的一切写操作 —— 名单越大，误伤越多；
 *   2. 名字像破坏性、但有意不确认的，必须写进 `DESTRUCTIVE_EXEMPT_ACTIONS` **并给理由**，
 *      由 `destructive-actions.test.ts` 保证"既不登记、也不豁免"的动作会让测试变红；
 *   3. **恒弹要显式声明**：副作用与参数无关的 action 写 `alwaysConfirm` 并写清理由，判定链会读
 *      这个字段；名字不像破坏性、又没写 `when` / `alwaysConfirm` 的条目不会命中。
 */

/**
 * 谓词触发面：有些动作**只有参数确实危险时**才该确认（典型是 SQL —— `execute` 里既可能跑
 * `SELECT` 也可能跑 `DELETE`，只看 action 名会把两者一起拦下）。
 *
 * 约定：`when` 返回 `false` ⇒ **这次调用不命中**，按未登记处理（既不弹确认、也不走拦截返回）；
 * 省略 `when` ⇒ 与既有条目一致（命中 action 即触发）。谓词必须是纯函数、只看参数，不读文件/不联网。
 */
export type DestructiveActionPredicate = (args: Record<string, unknown>) => boolean;

/** 需要用户核对的信息：只取标识类字段，密钥类一律不取 */
export type DestructiveTarget = {
    /** 资源标识（云函数名 / 集合名 / 存储路径 / 服务名 / 实例 ID） */
    resource?: string;
    /** 批量操作的数量。只有入参里真有条数时才填，不要用缺省值冒充 */
    count?: number;
    /** 同一 action 有不止一种诚实说法时，覆盖 spec.messageKey */
    messageKey?: MessageKey;
};

export type DestructiveActionSpec = {
    /** 确认文案的词典 key（文案里必须带 {resource}） */
    messageKey: MessageKey;
    /** 从入参抽"这次要动什么"；取不到时返回占位，不抛错 */
    target: (args: Record<string, unknown>) => DestructiveTarget;
    /** 可选的参数谓词：只有它返回 true 时这次调用才命中（见类型注释） */
    when?: DestructiveActionPredicate;
    /**
     * 可选：覆盖确认按钮文案。默认是 `confirmation.option.confirm`（"确认删除"）。
     * 只有动作不是删除、却被判定为需要执行前确认时才需要覆盖 —— 例如改 Realtime 的 Suspend
     * 只是断连，并没有删任何东西。
     */
    confirmLabelKey?: MessageKey;
    /**
     * Billable actions reuse this confirmation list. When true, the dialog must
     * include resource type, pricing basis/rate, and billing cycle.
     */
    billable?: boolean;
    /**
     * 可选：声明"这个 action 的副作用与参数无关，恒需执行前确认"，值是**理由**（守卫测试会检查非空）。
     *
     * 正常条目靠 `when` 按参数收窄范围；但有些 action 固定下发某个值（例如 enableRealtime 恒发
     * `Suspend=false`，在已挂起环境上必然断连），命中与参数无关，写 `when: () => true` 又违反
     * "when 必须是纯判定、空参返回 false"的约束，所以用它显式声明，而不是放宽整条规则。
     * `resolveDestructiveAction` 会读取它作为恒命中的依据，不是只给守卫测试看的注释。
     */
    alwaysConfirm?: string;
};

// ---- PostgreSQL：按**参数里的 SQL** 判定，而不是按 action 名 ----

/** 语句预览长度上限：确认框里要能看清"是哪条语句"，又不至于把整段脚本倒进去 */
const SQL_PREVIEW_MAX = 240;

function asSqlText(value: unknown): string {
    return typeof value === "string" ? value : "";
}

function sqlPreview(statement: string): string {
    const flattened = statement.replace(/\s+/g, " ").trim();
    return flattened.length > SQL_PREVIEW_MAX
        ? `${flattened.slice(0, SQL_PREVIEW_MAX)}…`
        : flattened;
}

/**
 * 从 SQL 脚本里挑出**需要确认的**语句。判据复用 `sql-risk.ts` 的 `isDestructiveSql`
 * （DROP / TRUNCATE / DELETE / ALTER…DROP|RENAME），再按调用点的**范围**收窄：
 *   - 交互式 `execute`：**DELETE 要拦**；DDL 类（DROP / TRUNCATE / ALTER…DROP）只在
 *     `allowDdlViaExecute === true` 时才可能执行，所以那时才拦（默认 false 时 DDL 走 migration，
 *     在那边拦）；
 *   - `applyMigration`：只拦 DDL 类（迁移里的 DELETE 不额外确认 —— 它是迁移的正常内容，
 *     而 Booker 给的清单就是 DROP / TRUNCATE / ALTER…DROP）。
 * `ALTER … RENAME` 在 `isDestructiveSql` 里也算破坏性，但它不改数据、也不在清单里，这里不收。
 */
function pgDestructiveStatements(
    args: Record<string, unknown>,
    scope: { allowDelete: boolean; allowDdl: boolean },
): string[] {
    const sqlText = asSqlText(args.sql);
    if (!sqlText.trim()) {
        return [];
    }
    return splitSqlStatements(sqlText).filter((statement) => {
        if (!isDestructiveSql(statement)) {
            return false;
        }
        const normalized = stripLeadingSqlComments(statement);
        const verb = getSqlVerb(normalized);
        if (verb === "DELETE") {
            return scope.allowDelete;
        }
        if (verb === "ALTER") {
            return scope.allowDdl && /\bDROP\b/i.test(normalized);
        }
        return scope.allowDdl && (verb === "DROP" || verb === "TRUNCATE");
    });
}

function pgExecuteDestructiveStatements(args: Record<string, unknown>): string[] {
    return pgDestructiveStatements(args, {
        allowDelete: true,
        allowDdl: args.allowDdlViaExecute === true,
    });
}

function pgApplyMigrationDestructiveStatements(args: Record<string, unknown>): string[] {
    return pgDestructiveStatements(args, { allowDelete: false, allowDdl: true });
}

/**
 * **`rollbackSql` 有意不扫**（按裁定先判定再决定，结论：它不该被拦）。
 *
 * 判定依据（看代码，不靠印象）：`args.rollbackSql` 只在 `databasePG.ts:2443` 与 `:2593`
 * 被**存进迁移记录**（`pending.Rollback = args.rollbackSql`，类型见 `:766` `Rollback?: string`），
 * 全仓**没有任何路径执行它**——没有读 `.Rollback` 去执行的地方，也没有 migration down / rollback
 * 动作；`repairMigration` 的 `reverted` 分支（`:3218-3224`）只改 `Status`，`applied` 分支传的是
 * 修复用的 `Query`（正向前进 SQL），都不是回滚脚本。
 *
 * 所以本次调用**不会执行** rollbackSql ⇒ 因它拦下这次 forward apply 是**误报**，不收。
 * 后续项：将来若新增"真正执行回滚"的入口（例如 migration down / rollback 动作），
 * 那个入口必须挂同一道闸（`when` 判 `rollbackSql`，范围同 ②）。
 */

/**
 * 命中的语句 → 确认框要显示的目标。
 *
 * 多条时除了 `count`，还要**换一份带 `{count}` 的文案**：预览只截首条（240 字），
 * 只点名第一条会让用户以为"就这一条"就点了确认。单条则沿用原文案，不出现"共 1 条"噪音。
 * 走的是既有机制：`DestructiveTarget.messageKey` 覆盖 spec 的 messageKey（护栏那行 `t()` 未改）。
 */
function statementsTarget(
    statements: string[],
    manyMessageKey: MessageKey,
): DestructiveTarget {
    const first = statements[0];
    return {
        resource: first ? sqlPreview(first) : undefined,
        ...(statements.length > 1
            ? { count: statements.length, messageKey: manyMessageKey }
            : {}),
    };
}

function asText(value: unknown): string | undefined {
    if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
    }
    if (typeof value === "number") {
        return String(value);
    }
    return undefined;
}

function capiParams(args: Record<string, unknown>): Record<string, unknown> {
    const params = args.params;
    if (params !== null && typeof params === "object" && !Array.isArray(params)) {
        return params as Record<string, unknown>;
    }
    return {};
}

/** DeleteItem is one match unless MgoIsMulti is set. A missing flag is not a count of 1. */
function capiDeleteItemTarget(args: Record<string, unknown>): DestructiveTarget {
    const params = capiParams(args);
    return {
        resource: asText(params.TableName),
        messageKey:
            params.MgoIsMulti === true
                ? "confirmation.message.deleteDocumentsQuery"
                : "confirmation.message.deleteDocumentsOne",
    };
}

/** DestroyEnv / DestroyPlatformEnv name the environment in params.EnvId, not the session binding. */
function capiDestroyEnvTarget(args: Record<string, unknown>): DestructiveTarget {
    return { resource: asText(capiParams(args).EnvId) };
}

/** DestroyMySQL takes EnvId only. The dialog must not invent an instance id. */
function capiDestroyMysqlTarget(): DestructiveTarget {
    return {
        resource: t("confirmation.message.mysqlThisEnv"),
        messageKey: "confirmation.message.destroyMysqlEnv",
    };
}

function capiCloudRunVersionServers(args: Record<string, unknown>): string | undefined {
    const versions = capiParams(args).SimpleVersions;
    if (!Array.isArray(versions)) {
        return undefined;
    }
    const names: string[] = [];
    for (const item of versions) {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
            continue;
        }
        const name = asText((item as Record<string, unknown>).ServerName);
        if (name && !names.includes(name)) {
            names.push(name);
        }
    }
    return names.length > 0 ? names.join(", ") : undefined;
}

/**
 * Document delete is keyed by `query` plus `isMulti`, not by a count.
 * `isMulti: true` removes every match; otherwise the API removes one match.
 * A `documents` array on this action is ignored by the handler, so it must not become a count.
 */
function documentDeleteTarget(args: Record<string, unknown>): DestructiveTarget {
    return {
        resource: asText(args.collectionName),
        messageKey:
            args.isMulti === true
                ? "confirmation.message.deleteDocumentsQuery"
                : "confirmation.message.deleteDocumentsOne",
    };
}

/** DestroyMySQL is scoped to the environment. `dbInstance` is an object, and only `instanceId` names it. */
function mysqlDestroyTarget(args: Record<string, unknown>): DestructiveTarget {
    const value = args.dbInstance;
    const instanceId =
        asText(value) ??
        (value !== null && typeof value === "object" && !Array.isArray(value)
            ? asText((value as Record<string, unknown>).instanceId)
            : undefined);
    if (instanceId) {
        return { resource: instanceId };
    }
    return {
        resource: t("confirmation.message.mysqlThisEnv"),
        messageKey: "confirmation.message.destroyMysqlEnv",
    };
}

/** manageAuthUsers.delete names users through `ids`; show a bounded preview, not a 100-id wall. */
function authUsersDeleteTarget(args: Record<string, unknown>): DestructiveTarget {
    const ids = Array.isArray(args.ids)
        ? args.ids
              .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
              .map((id) => id.trim())
        : [];
    if (ids.length === 0) {
        return { resource: undefined };
    }
    const preview = ids.slice(0, 5).join(", ");
    return {
        resource: ids.length > 5 ? `${preview} … (+${ids.length - 5})` : preview,
        count: ids.length,
    };
}

/** @todo 第一批：整资源删除（资源本身消失、影响面大且难自愈） */
export const DESTRUCTIVE_ACTIONS: Readonly<Record<string, DestructiveActionSpec>> = {
    "manageFunctions.deleteFunction": {
        messageKey: "confirmation.message.deleteFunction",
        target: (args) => ({ resource: asText(args.functionName) }),
    },
    "writeNoSqlDatabaseStructure.deleteCollection": {
        messageKey: "confirmation.message.deleteCollection",
        target: (args) => ({ resource: asText(args.collectionName) }),
    },
    "writeNoSqlDatabaseContent.delete": {
        messageKey: "confirmation.message.deleteDocumentsOne",
        target: documentDeleteTarget,
    },
    "manageStorage.delete": {
        messageKey: "confirmation.message.deleteStorage",
        target: (args) => ({ resource: asText(args.cloudPath) }),
    },
    "manageCloudRun.delete": {
        messageKey: "confirmation.message.deleteCloudRun",
        target: (args) => ({ resource: asText(args.serverName) }),
    },
    "manageMysqlDatabase.destroyMySQL": {
        messageKey: "confirmation.message.destroyMysql",
        target: mysqlDestroyTarget,
    },
    "manageAuthUsers.delete": {
        messageKey: "confirmation.message.deleteAuthUsers",
        target: authUsersDeleteTarget,
    },

    // 谓词型（参数里确实有破坏性 SQL 才拦）：
    "managePgDatabase.execute": {
        messageKey: "confirmation.message.pgExecuteDestructiveSql",
        when: (args) => pgExecuteDestructiveStatements(args).length > 0,
        target: (args) =>
            statementsTarget(
                pgExecuteDestructiveStatements(args),
                "confirmation.message.pgExecuteDestructiveSqlMany",
            ),
    },
    "managePgDatabase.applyMigration": {
        messageKey: "confirmation.message.pgApplyMigrationDestructive",
        when: (args) => pgApplyMigrationDestructiveStatements(args).length > 0,
        target: (args) =>
            statementsTarget(
                pgApplyMigrationDestructiveStatements(args),
                "confirmation.message.pgApplyMigrationDestructiveMany",
            ),
    },
    // Realtime 的开通与挂起其实是同一个下发：Modify(Suspend=false|true)。
    //   - modifyRealtime：只有传 suspend 才命中（限流/频道策略只是配置变更、不断连）
    //   - enableRealtime：恒命中。它固定下发 Suspend=false，在已挂起的环境上等同于恢复服务并断连，
    //     与 modifyRealtime({ suspend: false }) 后果完全一致，两条入口必须给同一道确认。
    "managePgDatabase.modifyRealtime": {
        messageKey: "confirmation.message.pgRealtimeSuspend",
        confirmLabelKey: "confirmation.option.confirmSetting",
        when: (args) => args.suspend !== undefined,
        target: (args) => ({
            resource: t(
                args.suspend === true
                    ? "confirmation.message.realtimeSuspendOn"
                    : "confirmation.message.realtimeSuspendOff",
            ),
        }),
    },
    "managePgDatabase.enableRealtime": {
        messageKey: "confirmation.message.pgRealtimeEnable",
        confirmLabelKey: "confirmation.option.confirmSetting",
        alwaysConfirm:
            "固定下发 Suspend=false，与参数无关；环境已挂起时会恢复服务并断开全部在线连接，未开通时首次调用会自动完成开通",
        target: () => ({ resource: t("confirmation.message.realtimeEnableAction") }),
    },
};

/**
 * Billable actions that create or change paid resources. They reuse the same
 * confirmation list shape as destructive actions so skip-list parsing stays
 * shared. Names are not delete-like, so each entry declares alwaysConfirm.
 */
export const BILLABLE_ACTIONS: Readonly<Record<string, DestructiveActionSpec>> = {
    "manageEnv.create": {
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        alwaysConfirm:
            "Creating an environment starts a paid package; confirmation is independent of other arguments",
        target: (args) => ({ resource: asText(args.alias) ?? asText(args.packageId) }),
    },
    "manageEnv.modifyPlan": {
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        alwaysConfirm:
            "Changing an environment package changes the billed plan; confirmation is independent of other arguments",
        target: (args) => ({ resource: asText(args.packageId) ?? asText(args.envId) }),
    },
    "manageEnv.renew": {
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        alwaysConfirm:
            "Renewing an environment charges for another billing period; confirmation is independent of other arguments",
        target: (args) => ({ resource: asText(args.envId) }),
    },
    "manageLogs.createLogService": {
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        alwaysConfirm:
            "Enabling CLS log service provisions a billed log resource; confirmation is independent of other arguments",
        target: (args) => ({ resource: asText(args.envId) }),
    },
    "manageCloudRun.initEnv": {
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        alwaysConfirm:
            "Initializing CloudRun provisions billed compute capacity; confirmation is independent of other arguments",
        target: (args) => ({ resource: asText(args.envId) }),
    },
};

/**
 * Whole-resource deletes that the dedicated tools already confirm, when the
 * same call arrives as `callCloudApi`. Match `service` + `Action` exactly
 * (case-insensitive, so a casing variant cannot skip the dialog). A Delete /
 * Destroy prefix is not a match: that would also stop CVM, security-group and
 * read calls.
 *
 * Cloud storage has no entry. COS is outside the `callCloudApi` service allow-list.
 * `RunCommands` and `RunSql` stay out: they carry free-form commands, not one Action.
 */
export type CapiDestructiveCall = {
    service: string;
    action: string;
    messageKey: MessageKey;
    /** Omit to confirm every call of this pair. */
    when?: (args: Record<string, unknown>) => boolean;
    target: (args: Record<string, unknown>) => DestructiveTarget;
    confirmLabelKey?: MessageKey;
    billable?: boolean;
};

export const CAPI_DESTRUCTIVE_CALLS: readonly CapiDestructiveCall[] = [
    {
        service: "tcb",
        action: "DeleteFunction",
        messageKey: "confirmation.message.deleteFunction",
        target: (args) => ({ resource: asText(capiParams(args).FunctionName) }),
    },
    {
        service: "scf",
        action: "DeleteFunction",
        messageKey: "confirmation.message.deleteFunction",
        target: (args) => ({ resource: asText(capiParams(args).FunctionName) }),
    },
    {
        service: "tcb",
        action: "DeleteTable",
        messageKey: "confirmation.message.deleteCollection",
        target: (args) => ({ resource: asText(capiParams(args).TableName) }),
    },
    {
        service: "tcb",
        action: "DeleteItem",
        messageKey: "confirmation.message.deleteDocumentsOne",
        target: capiDeleteItemTarget,
    },
    {
        service: "tcb",
        action: "DestroyEnv",
        messageKey: "confirmation.message.destroyEnv",
        target: capiDestroyEnvTarget,
    },
    {
        service: "tcb",
        action: "DestroyPlatformEnv",
        messageKey: "confirmation.message.destroyEnv",
        target: capiDestroyEnvTarget,
    },
    {
        service: "tcb",
        action: "DestroyMySQL",
        messageKey: "confirmation.message.destroyMysqlEnv",
        target: capiDestroyMysqlTarget,
    },
    {
        service: "tcbr",
        action: "DeleteCloudRunServer",
        messageKey: "confirmation.message.deleteCloudRun",
        target: (args) => ({ resource: asText(capiParams(args).ServerName) }),
    },
    {
        service: "tcbr",
        action: "DeleteCloudRunVersions",
        messageKey: "confirmation.message.deleteCloudRun",
        when: (args) => capiParams(args).IsDeleteServer === true,
        target: (args) => ({ resource: capiCloudRunVersionServers(args) }),
    },
    // CynosDB 集群：`IsolateCluster` 是「隔离」不是「删除」，但隔离期结束会被销毁 ——
    // 从"数据还能不能拿回来"看等于延迟删除，所以同样要确认。
    {
        service: "cynosdb",
        action: "IsolateCluster",
        messageKey: "confirmation.message.isolateCluster",
        target: (args) => ({ resource: asText(capiParams(args).ClusterId) }),
    },
    {
        service: "cynosdb",
        action: "DestroyCluster",
        messageKey: "confirmation.message.destroyCluster",
        target: (args) => ({ resource: asText(capiParams(args).ClusterId) }),
    },
];

function capiBranchName(args: Record<string, unknown>): string | undefined {
    const setting = capiParams(args).BranchSetting;
    if (setting !== null && typeof setting === "object" && !Array.isArray(setting)) {
        return asText((setting as Record<string, unknown>).BranchName);
    }
    return asText(capiParams(args).EnvId);
}

/** Billable callCloudApi pairs. Matching is exact service + Action, same as destructive CAPI. */
export const CAPI_BILLABLE_CALLS: readonly CapiDestructiveCall[] = [
    {
        service: "tcb",
        action: "CreateEnv",
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        target: (args) => ({
            resource: asText(capiParams(args).Alias) ?? asText(capiParams(args).PackageId),
        }),
    },
    {
        service: "tcb",
        action: "ModifyEnvPlan",
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        target: (args) => ({
            resource: asText(capiParams(args).PackageId) ?? asText(capiParams(args).EnvId),
        }),
    },
    {
        service: "tcb",
        action: "RenewEnv",
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        target: (args) => ({ resource: asText(capiParams(args).EnvId) }),
    },
    {
        service: "tcb",
        action: "CreateBranch",
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        target: (args) => ({ resource: capiBranchName(args) }),
    },
    {
        service: "tcb",
        action: "CreateEnvResource",
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        target: (args) => ({ resource: asText(capiParams(args).EnvId) }),
    },
    {
        service: "tcbr",
        action: "InitializeCloudRunResource",
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        target: (args) => ({ resource: asText(capiParams(args).EnvId) }),
    },
    {
        service: "tcbr",
        action: "CreateCloudRunServer",
        messageKey: "confirmation.message.billable",
        confirmLabelKey: "confirmation.option.confirmCharge",
        billable: true,
        target: (args) => ({ resource: asText(capiParams(args).ServerName) }),
    },
];

export function capiDestructiveKey(service: string, action: string): string {
    return `callCloudApi.${service}.${action}`;
}

/** Keys a skip-list entry may name: `tool.action`, or `callCloudApi.service.Action`. */
export function destructiveConfirmationKeys(): string[] {
    return [
        ...Object.keys(DESTRUCTIVE_ACTIONS),
        ...Object.keys(BILLABLE_ACTIONS),
        ...CAPI_DESTRUCTIVE_CALLS.map((spec) => capiDestructiveKey(spec.service, spec.action)),
        ...CAPI_BILLABLE_CALLS.map((spec) => capiDestructiveKey(spec.service, spec.action)),
    ];
}

export function isBillableActionKey(key: string): boolean {
    if (BILLABLE_ACTIONS[key]?.billable) {
        return true;
    }
    return CAPI_BILLABLE_CALLS.some((spec) => capiDestructiveKey(spec.service, spec.action) === key);
}

/**
 * 名字像破坏性、但**有意不做执行前确认**的动作。每条都要写理由。
 *
 * 两类理由：① 可重建 / 影响面小，误删代价低；② 风险性质不同、需换别的手段（见 PLAN 的 D 系列决策）。
 */
export const DESTRUCTIVE_EXEMPT_ACTIONS: Readonly<Record<string, string>> = {
    "envDomainManagement.delete":
        "删安全域名只改浏览器 CORS 白名单，可随时重新添加；不动数据、也不下线任何访问入口。",
    "manageEnv.removeSecurityDomain": "同上（安全域名＝CORS 白名单，可重建）。",
    "manageFunctions.deleteFunctionTrigger":
        "触发器可在控制台重建；且它常随函数一起消失，删函数本身已确认。",
    "manageFunctions.deleteLayerVersion": "层版本可重新发布，误删不丢源码。",
    "manageHosting.delete": "静态托管可重新部署恢复（源码在本地/仓库里）。",
    "manageGateway.deleteRoute": "路由可重新绑定，不影响数据。",
    "manageGateway.deleteCustomDomain": "自定义域名可重新绑定（证书与解析另有来源）。",
    "manageAppAuth.deleteProvider": "登录渠道配置可重建；第二批候选。",
    "manageAppAuth.deleteApiKey":
        "密钥可重新签发；第二批候选 —— 删掉会让已上线的集成立刻中断，需要单独评估。",
    "manageApps.deleteAppVersion": "版本可重新发布；第二批候选。",
    "manageApps.deleteApp": "应用记录可重建；第二批候选 —— 删应用会中断线上入口，需要单独评估。",
    "managePermissions.deleteRoles":
        "风险是把自己锁在外面，确认框解决不了这个问题；按 PLAN D4 单独评估（应改为删除前校验剩余管理员）。",
    "managePermissions.removeRoleMembers": "同上（权限类，另立项处理）。",
    "managePermissions.removeRolePolicies": "同上（权限类，另立项处理）。",
    "managePermissions.deleteUsers": "同上（权限类，另立项处理）。",
};

/**
 * 动作名是否"看起来会破坏东西"：守卫测试据此找出未登记项。
 *
 * `isolate` 也算：CynosDB 的 `IsolateCluster` 是「隔离」，隔离期结束就销毁 ——
 * 名字里没有删除的字，效果却是延迟删除。漏掉它会让这类"改名逃生"的动作溜过守卫。
 */
export const DESTRUCTIVE_NAME_PATTERN = /^(delete|destroy|drop|remove|truncate|clear|isolate)/i;

export type ResolvedDestructiveAction = {
    /** `工具名.action` */
    key: string;
    action: string;
    spec: DestructiveActionSpec;
};

function resolveCapiCall(
    args: Record<string, unknown>,
    calls: readonly CapiDestructiveCall[],
): ResolvedDestructiveAction | undefined {
    const service = asText(args.service)?.toLowerCase();
    const action = asText(args.action)?.toLowerCase();
    if (!service || !action) {
        return undefined;
    }
    const matched = calls.find(
        (spec) => spec.service.toLowerCase() === service && spec.action.toLowerCase() === action,
    );
    if (!matched || (matched.when && !matched.when(args))) {
        return undefined;
    }
    return {
        key: capiDestructiveKey(matched.service, matched.action),
        action: matched.action,
        spec: {
            messageKey: matched.messageKey,
            target: matched.target,
            confirmLabelKey: matched.confirmLabelKey,
            billable: matched.billable,
        },
    };
}

function resolveCapiDestructive(args: Record<string, unknown>): ResolvedDestructiveAction | undefined {
    return resolveCapiCall(args, CAPI_DESTRUCTIVE_CALLS) ?? resolveCapiCall(args, CAPI_BILLABLE_CALLS);
}

function resolveDedicatedAction(
    toolName: string,
    record: Record<string, unknown>,
    table: Readonly<Record<string, DestructiveActionSpec>>,
): ResolvedDestructiveAction | undefined {
    const action = record.action;
    if (typeof action !== "string") {
        return undefined;
    }
    const key = `${toolName}.${action}`;
    const spec = table[key];
    if (!spec) {
        return undefined;
    }
    if (spec.when) {
        if (spec.when(record) !== true) {
            return undefined;
        }
    } else if (!spec.alwaysConfirm?.trim() && !DESTRUCTIVE_NAME_PATTERN.test(action)) {
        // Always-confirm must be declared; a missing `when` is not a declaration.
        return undefined;
    }
    return { key, action, spec };
}

/**
 * Decide whether this call is on the confirmation list. No path guesses from a name prefix:
 *   1. `callCloudApi` matches an explicit `service` + `Action` pair.
 *   2. Dedicated tools match `tool.action` exactly.
 *   3. An entry with `when` matches only when that predicate returns true, so one action
 *      can cover both a read and a delete (SQL).
 *   4. An entry with `alwaysConfirm` matches on every call; the field is the reason and is
 *      read here at runtime. Without either `when` or `alwaysConfirm`, only delete-named
 *      actions keep the legacy always-match behaviour — a non-destructive-looking action
 *      never becomes a silent always-confirm just because `when` is missing.
 */
export function resolveDestructiveAction(
    toolName: string,
    args: unknown,
): ResolvedDestructiveAction | undefined {
    const record = (args ?? {}) as Record<string, unknown>;
    if (toolName === "callCloudApi") {
        return resolveCapiDestructive(record);
    }
    return (
        resolveDedicatedAction(toolName, record, DESTRUCTIVE_ACTIONS) ??
        resolveDedicatedAction(toolName, record, BILLABLE_ACTIONS)
    );
}

/**
 * **问不了人就不能执行**的那一档 —— 上面两张名单只解决「弹不弹」，这里解决「弹不出来时怎么办」。
 *
 * 判据一句话：**一次调用就能让一整块数据消失、且平台没有回收站。**
 * 「一整块」＝ 实例 / 环境 / 集合 / 目录 / 整张表。
 *
 * 为什么需要单独一张表而不是复用 `DESTRUCTIVE_ACTIONS`：那张表的口径是「执行前值得问一句」，
 * 里面既有删整个实例，也有删一条文档。前者在客户端不支持表单确认时**不能放行**，后者放行了
 * 才有人用（业务本来就在删数据）。用同一张表会让两道闸门互相拖累。
 *
 * 只有客户端声明了 form elicitation 时才有人可问；问不了的人在这张表上直接拒绝执行，
 * 返回「去控制台操作」。`CLOUDBASE_MCP_DESTRUCTIVE_POLICY=observe|allow` 可降级（见 confirmation-guard）。
 */
export type FailClosedRule = {
    /** `工具名.action` 或 `callCloudApi.<service>.<Action>` */
    key: string;
    /** 命中 key 之后再看参数：返回 false 表示这次调用不在这一档 */
    when?: (args: Record<string, unknown>) => boolean;
};

/** 软删（进回收站）与硬删走不同的路。埋点与真实入参里 `DeleteDirectly` 有布尔与字符串两种形态。 */
function isHardDeleteEnv(args: Record<string, unknown>): boolean {
    const flag = capiParams(args).DeleteDirectly;
    return flag === true || flag === "true";
}

/** 只认 DDL 类（DROP / TRUNCATE）—— DELETE 是业务 DML，不在这一档 */
function hasDdlOnlyDestructive(args: Record<string, unknown>): boolean {
    return pgDestructiveStatements(args, { allowDelete: false, allowDdl: true }).length > 0;
}

export const FAIL_CLOSED_RULES: ReadonlyArray<FailClosedRule> = [
    { key: "manageMysqlDatabase.destroyMySQL" },
    { key: "callCloudApi.tcb.DestroyMySQL" },
    { key: "callCloudApi.tcb.DestroyPlatformEnv" },
    { key: "callCloudApi.tcb.DestroyEnv", when: isHardDeleteEnv },
    { key: "callCloudApi.cynosdb.IsolateCluster" },
    { key: "callCloudApi.cynosdb.DestroyCluster" },
    { key: "writeNoSqlDatabaseStructure.deleteCollection" },
    {
        key: "manageStorage.delete",
        // 缺省按目录处理（拦），只有明确 isDirectory === false 才放行：
        // 老版本客户端可能不带这个字段，宁可多拦一次也不要整目录被删掉。
        when: (args) => args.isDirectory !== false,
    },
    { key: "managePgDatabase.execute", when: hasDdlOnlyDestructive },
    { key: "managePgDatabase.applyMigration", when: hasDdlOnlyDestructive },
    // Billable creates must not run silently when the client cannot ask.
    { key: "manageEnv.create" },
    { key: "manageEnv.modifyPlan" },
    { key: "manageEnv.renew" },
    { key: "manageLogs.createLogService" },
    { key: "manageCloudRun.initEnv" },
    { key: "callCloudApi.tcb.CreateEnv" },
    { key: "callCloudApi.tcb.ModifyEnvPlan" },
    { key: "callCloudApi.tcb.RenewEnv" },
    { key: "callCloudApi.tcb.CreateBranch" },
    { key: "callCloudApi.tcb.CreateEnvResource" },
    { key: "callCloudApi.tcbr.InitializeCloudRunResource" },
    { key: "callCloudApi.tcbr.CreateCloudRunServer" },
];

const FAIL_CLOSED_KEYS = new Set(FAIL_CLOSED_RULES.map((rule) => rule.key));

/** 这次调用是不是「问不了人也不能做」的那一档 */
export function isFailClosedAction(key: string, args: unknown): boolean {
    if (!FAIL_CLOSED_KEYS.has(key)) {
        return false;
    }
    const record = (args ?? {}) as Record<string, unknown>;
    return FAIL_CLOSED_RULES.some(
        (rule) => rule.key === key && (!rule.when || rule.when(record)),
    );
}
