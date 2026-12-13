import { defineModule } from "../types.js";

export const permissions = defineModule(
  {
    queryTitle: "查询 CloudBase 权限与用户配置",
    pgUsesRls:
      "当前环境是 PostgreSQL，没有传统资源权限与角色体系，{action} 不可用。PG 的访问控制由 RLS（行级安全）与 OPA policy 表达。",
    pgUsesRlsQueryReason: "读取 PG 环境的 OPA 用户策略（authz.user.rego）。",
    pgUsesRlsWriteReason:
      "写入 PG 环境的 OPA 用户策略；表级权限请用 managePgDatabase 执行 CREATE POLICY。",
    queryDescription:
      "查询 CloudBase 权限与用户配置，支持查询资源权限（数据库/云函数/存储桶等）、角色列表/详情、应用用户列表/详情，以及网关 OPA 授权策略。\n\n示例：\n- 列出旧网关策略：`action=\"listPolicy\"`（只有真实查询为空才等于「没有策略」；PG / OPA 引擎环境会跳过查询，返回 `skipped=true` 与空列表，**不代表没有策略**，请改用 getPolicy）\n- 读取用户 Rego：`action=\"getPolicy\"`；平台扩展策略：`action=\"getPolicy\", extension=true`\n\n📌 跨后端边界提示：调用前先用 `queryEnv(action=\"info\", envId=...)` 看 `EnvInfo.RuntimeBackends`。`resourceType=\"noSqlDatabase\"` 查询的是 CloudBase NoSQL 集合规则，与 CloudBase PostgreSQL（PG）表的行级安全（RLS）是两套独立机制——同一个 PG 环境里 NoSQL 集合若仍在使用，对那些集合查询本工具结果**仍然有效**。要查 PG 表 RLS，请改用 `queryPgDatabase(action=\"sql\", sql=\"SELECT * FROM pg_policies WHERE tablename=...\")`。本工具不涉及 MySQL 权限。\n\n⚠️ PostgreSQL 环境：平台 `DescribeResourcePermission` 对 PG 环境会直接拒绝。当 `resourceType=\"function\"` 时，本工具会自动回退到 Manager SDK `describeEnvAuthzConfig`（与 CLI `tcb policy get` 一致，读取 `authz.user.rego`）。显式 OPA 策略请用 `listPolicy` / `getPolicy`。\n\n⚠️ 角色类 action（`listRoles` / `getRole`）在 **PostgreSQL 类型环境**下平台侧一律拒绝（`The current API does not support PostgreSQL type environments.`）——这是平台能力边界，不是配置问题：本工具会直接短路返回 `nextActions`，不再请求平台，**不要在 PG 环境反复重试**；PG 环境请改用 RLS（`managePgDatabase(action=\"execute\")` 跑 `CREATE POLICY`）或控制台管理权限。",
    manageTitle: "管理 CloudBase 权限与用户配置",
    manageDescription:
      "管理 CloudBase 权限与用户配置，支持修改资源权限（数据库/云函数/存储桶等）、角色管理、成员与策略增删、应用用户 CRUD，以及设置网关 OPA Rego 策略。\n\n示例：\n- 设置存储桶为私有：`action=\"updateResourcePermission\", resourceType=\"storage\", resourceId=\"bucket-name\", permission=\"PRIVATE\"`\n- 放开云函数匿名/未登录访问（PG 会走 OPA）：`action=\"updateResourcePermission\", resourceType=\"function\", resourceId=\"myFn\", permission=\"CUSTOM\", securityRule='{\"invoke\":true}'`\n- 直接设置用户 Rego：`action=\"setPolicy\", regoContent=\"package authz.user\\n\\ndefault allow := false\\n\", confirm=true`（⚠️ 立即禁用旧网关鉴权）\n\n注意：`createUser` / `updateUser` 是环境侧应用用户管理能力，适合测试账号、管理员或预置用户，不应替代浏览器里的 Web SDK 注册表单；前端用户名密码注册应使用 `auth.signUp({ username, password })`，登录应使用 `auth.signInWithPassword({ username, password })`。直接在浏览器里用 `auth.signUp` 创建用户名密码用户取决于 SDK/provider 支持，使用前必须验证；不支持时应走后端或管理端边界，不能在浏览器暴露密钥。`securityRule` 的详细语义取决于 `resourceType`：`doc._openid`、`auth.openid`、查询条件子集校验，以及 `create` / `update` / `delete` JSON 模板仅适用于 `resourceType=\"noSqlDatabase\"` 的文档数据库安全规则；配置 `function` 或 `storage` 时，请参考各自官方安全规则文档，而不是复用 NoSQL 模板。\n\n📌 跨后端边界提示：调用前先用 `queryEnv(action=\"info\", envId=...)` 看 `EnvInfo.RuntimeBackends`：\n- `resourceType=\"noSqlDatabase\"` 仅作用于 CloudBase NoSQL 文档数据库的集合；CloudBase PostgreSQL（PG）表的行级权限**不**受它控制——PG 表请改用 RLS：`managePgDatabase(action=\"execute\", confirm=true)` 跑 `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` 与 `CREATE POLICY ...`。同一个 PG 环境里如果还有 NoSQL 集合在用，对那些**集合**继续使用 `noSqlDatabase` 规则是正确的——不是\"PG 环境就禁用本工具\"。\n- `resourceType=\"storage\"` 控制的是 NoSQL/COS 存储桶 ACL；PG 的 `pgstore` bucket 不在此 `resourceType` 覆盖范围内。\n- 本工具不涉及 MySQL；MySQL 数据库权限请走 MySQL 自身的 GRANT/REVOKE 语句（通过 `manageMysqlDatabase`）。\n\n⚠️ PostgreSQL 环境：平台 `ModifyResourcePermission` 对 PG 环境会直接拒绝。当 `resourceType=\"function\"` 时，本工具会自动回退到 Manager SDK `modifyEnvAuthzConfig`（写入 `authz.user.rego`）。`securityRule` 可传完整 Rego（`package authz.user`）或 `'{\"invoke\":true}'`（自动生成放通 anonymous/unauthenticated 调 functions 的策略）。设置 Rego 后会替换该环境整个用户策略文档（对全环境生效，不是单个函数/资源），旧网关鉴权立即失效且不会回退，与 CLI 行为一致。显式 OPA 策略请优先用 `action=\"setPolicy\"`。\n\n⚠️ 角色类 action（`createRole` / `deleteRoles` / `updateRole`）在 **PostgreSQL 类型环境**下平台侧一律拒绝（`The current API does not support PostgreSQL type environments.`）——平台能力边界，不是配置问题，**不要在 PG 环境反复重试**；PG 环境请改用 RLS（`managePgDatabase(action=\"execute\")` 跑 `CREATE POLICY`）或控制台管理权限。",
    writeVerificationHint:
      "对于 {resourceId} 这类有后端权限控制的集合，前端调用 .doc(id).update() / .doc(id).remove() 后，不能只看是否没有抛异常。请显式检查返回结果中的 updated / deleted 是否大于 0；如果 result.code、result.message 存在，或 updated / deleted 为 0，要把它当作真实失败并向上抛错。",
    permissionPropagationHint:
      "刚更新完 {resourceId} 的安全规则时，后端权限通常在数秒到约 30 秒内生效。若紧接着的真实写操作仍返回 DATABASE_PERMISSION_DENIED，请先间隔数秒用同一登录态重试同一条 .doc(id).update() / .doc(id).remove()；不要盲等数分钟，也不要立刻连续重写规则，更不要在短暂传播窗口里把旧拒绝直接当成规则表达式仍然错误。",
    validateRegoEmpty: "action=setPolicy 需要非空 regoContent（对齐 CLI `tcb policy set <regoContent>`）。",
    validateRegoPackage: "Rego 策略必须以 `package authz.user` 开头（对齐 https://docs.cloudbase.net/cli-v1/policy/management ）。",
    validateRegoBraces: "Rego 策略花括号不匹配（{={open}, }={close}）。请检查语法后再调用 setPolicy。",
    regoInputRequired:
      "PostgreSQL 环境通过 OPA Rego 管理 HTTP/云函数网关鉴权（与 CLI `tcb policy set` 相同），" +
      "而不是 ModifyResourcePermission / 云函数 security-rule JSON。请二选一传入：\n" +
      "1) permission=\"CUSTOM\"，且 securityRule 为以 `package authz.user` 开头的完整 Rego 文档；或\n" +
      "2) permission=\"CUSTOM\"，且 securityRule='{\"invoke\":true}'，用于生成放通所有云函数的 allow 策略。\n" +
      "详见 https://docs.cloudbase.net/cli-v1/policy/management",
    managerNoDescribeEnvAuthz: "当前 @cloudbase/manager-node 未暴露 permission.describeEnvAuthzConfig。请升级 manager-node（>= 5.5.5）以对齐 CLI tcb policy get。",
    managerNoModifyEnvAuthz: "当前 @cloudbase/manager-node 未暴露 permission.modifyEnvAuthzConfig。请升级 manager-node（>= 5.5.5）以对齐 CLI tcb policy set。",
    managerNoDescribeResourcePolicyList: "当前 @cloudbase/manager-node 未暴露 permission.describeResourcePolicyList。请升级 manager-node（>= 5.5.5）以对齐 CLI tcb policy list。",
    pgModifyUnsupported:
      "PostgreSQL 环境不支持 ModifyResourcePermission。请对齐 CLI `tcb policy set`：" +
      "使用 permission=\"CUSTOM\"，并传入 OPA Rego（package authz.user）" +
      "或 securityRule='{\"invoke\":true}'（放通所有云函数）。" +
      "底层错误：{message}",
    mustBeArray: "{label} 必须是数组",
    roleLookupNote:
      "如果你需要 app-level admin override（例如 CMS 中 admin 可编辑所有文章，而 editor 只能编辑自己的文章），CUSTOM 规则通常是必要的。一个已验证可用的模式是：角色集合文档主键就是 auth.uid，并在文章权限里写 get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid。若现有 schema 已经有 users / profiles / user_roles 其一，请复用已存在且能通过 _id == auth.uid 直接 get() 到的那一份；不要把 where({ uid }) 查询得到的集合误写成 get(`database.users.${auth.uid}`)。",
    recommendedClientWritePattern:
      "对于 CMS 文章这类使用 app-level admin override 的 CUSTOM 规则，前端可继续使用 db.collection('{resourceId}').doc(id).update(...) / remove(...)。关键是安全规则要采用已验证模式：get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid，并且文章文档中要真实写入 authorId。",
    createRuleSummary: "create 规则不应引用 doc.*，因为 create 时文档尚未存在。",
    createRuleDetail:
      "CloudBase 的 create 规则验证的是写入数据（request.data），此时文档尚不存在，doc.* 不可用。" +
      "请将 create 规则改为仅使用 auth.* 检查（如 auth.uid != null && auth.loginType != 'ANONYMOUS'），" +
      "或在写入时将 owner 字段（如 _openid / authorId）写入 request.data，然后在 create 规则中用 request.data._openid == auth.openid 做校验。" +
      "read / update / delete 规则可以使用 doc.* 引用已有文档字段，且客户端查询条件必须是规则约束的子集（如 _openid: '{openid}'）。",
    docIdWriteSummary: "当前安全规则在 document-id 写入场景下可能被后端直接拒绝。",
    docIdWriteDetail:
      "这类规则经常在 owner-only 集合里被写错，但对于 CMS 文章这种“admin 可编辑所有文章、editor 只能编辑自己的文章”的场景，已验证可用的做法是保留 doc.authorId，并通过独立角色集合做 admin override：get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid。不要默认改成 where(...)，也不要把同集合 owner 判断重写成 ``get(`database.collection.${doc._id}`)``。",
    invalidGetPathSummary: "get() 的 path 只应包含 collection 和 documentId，不应把字段名拼进 path 字符串。",
    invalidGetPathDetail:
      "请写成 ``get(`database.collection.${doc._id}`).fieldName``，而不是把字段名拼进 path。安全规则的表达式不支持用 + 拼接 get() 的 path 参数——形如 get('database.collection.' + doc._id) 的规则在保存时就会被判 rule invalid，请改用反引号模板字符串。但在 CMS 文章权限里，不要把同集合文档当成默认首选方案；更稳的模式是读取单独的角色集合：``get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid``。",
    templateLiteralSummary: "${...} 出现在引号字符串里也能被引擎识别，但官方形态是反引号模板字符串。",
    templateLiteralDetail:
      "推荐统一写成 ``get(`database.user_roles.${auth.uid}`).role == 'admin'``。真正会被拒绝的不是 ${...}，而是另外两种写法：不含 ${...} 的裸引号字面量（如 get('database.admin_locks.article_lock')，请求时会返回 500），以及用 + 拼接的 get(`database.user_roles.${auth.uid}`)（保存规则时判 rule invalid）。对于 CMS 文章这类需要 app-level admin override 的规则，请优先使用 user_roles + doc.authorId 模式。",
    bucketMissing: "存储 Bucket {bucket} 不存在",
    bucketsMissing: "以下存储 Bucket 不存在: {buckets}",
    paramRequired: "action={action} 时必须提供 {param}",
    getResourcePermissionParamsRequired: "action=getResourcePermission 时必须提供 resourceType 和 resourceId",
    getUserParamsRequired: "action=getUser 时必须提供 uid 或 username",
    updateResourcePermissionParamsRequired: "action=updateResourcePermission 时必须提供 resourceType、resourceId 和 permission",
    createRoleParamsRequired: "action=createRole 时必须提供 roleName 和 roleIdentity",
    createUserParamsRequired: "action=createUser 时必须提供 username 和 password",
    policyIdsUnsupported: "action={action} 暂不支持 policyIds。请改传 policies，且每项至少包含 ResourceType 和 Resource。",
    policiesRequired: "action={action} 时必须提供 policies，且每项至少包含 ResourceType 和 Resource。",
    setPolicyConfirmRequired: "action=setPolicy 会立即禁用旧网关鉴权（对齐 CLI `tcb policy set`），必须显式传 confirm=true。",
    getResourcePermissionSuccess: "资源权限查询成功",
    getResourcePermissionFallbackSuccess: "资源权限查询成功（PostgreSQL 环境已回退到 describeEnvAuthzConfig / tcb policy get）",
    listResourcePermissionsSuccess: "资源权限列表查询成功",
    listResourcePermissionsFallbackSuccess: "资源权限列表查询成功（PostgreSQL 环境已回退到 describeEnvAuthzConfig / tcb policy get）",
    listResourcePermissionsEmpty:
      "这个环境里没有 {resourceType} 类型的资源，所以权限列表是空的 —— 这不是权限不足，也不是查询写错了。",
    emptyNoSqlOnPgHint:
      "PostgreSQL 环境没有 NoSQL 集合，权限用行级安全（RLS）管理：查询现有策略用 queryPgDatabase(action=\"sql\", sql=\"SELECT * FROM pg_policies\")，新增策略用 managePgDatabase(action=\"execute\") 执行 CREATE POLICY。",
    listRolesSuccess: "角色列表查询成功",
    getRoleSuccess: "角色详情查询成功",
    listUsersSuccess: "应用用户列表查询成功",
    getUserSuccess: "应用用户详情查询成功",
    listPolicyNote: "真实查询结果为空：该环境还在用旧网关（authpolicy）引擎，且没有任何网关策略条目。身份侧的授权（角色）不在这个列表里，需要时另看 action=listRoles。",
    listPolicySkippedNote: "本次未发起查询（PG 环境或 authz_engine=opa），skipped=true 且列表为空**不代表该环境没有鉴权策略**。请用 action=getPolicy 读用户策略、action=getPolicy + extension=true 读平台注入策略，再判断 403 / 权限问题。",
    listPolicyNoData: "网关授权策略列表响应里没有策略数据（`PolicyList` / `Total` 均缺失），无法判断是否存在策略（不要当成 0 条）。请重试；若持续失败请升级 CloudBase MCP。",
    listPolicyReadUserRego: "读取用户 Rego 层（authz.user.rego）；PG / OPA 环境下该层参与鉴权",
    listPolicyReadExtensionRego: "读取平台注入的 Rego 层（authz.platform.extension.rego，只读）：用 getPolicy + extension=true",
    listPolicySuccess: "网关授权策略列表查询成功",
    getPolicyExtensionSuccess: "平台扩展 OPA 策略查询成功（authz.platform.extension.rego）",
    getPolicySuccess: "用户 OPA 策略查询成功（authz.user.rego）",
    updateResourcePermissionSuccess: "资源权限更新成功",
    updateResourcePermissionFallbackSuccess: "资源权限更新成功（PostgreSQL 环境已回退到 modifyEnvAuthzConfig / tcb policy set）",
    createRoleSuccess: "角色创建成功",
    updateRoleSuccess: "角色更新成功",
    deleteRolesSuccess: "角色删除成功",
    createUserSuccess: "应用用户创建成功",
    updateUserSuccess: "应用用户更新成功",
    deleteUsersSuccess: "应用用户删除成功",
    setPolicySideEffect: "设置 authz.user.rego 替换的是该环境整个用户策略文档（对全环境生效，不是单个函数/资源）；写入后旧网关鉴权立即失效且不会回退，平台注入层不受影响。调用前请先用 getPolicy 读取现有策略。",
    setPolicySuccess: "用户 OPA Rego 策略设置成功（旧网关鉴权已失效）",
    "schema.extension": "仅 action=getPolicy。true=读取平台为该环境单独配置的策略（authz.platform.extension.rego），默认 false=用户策略（authz.user.rego），对齐 CLI `tcb policy get --extension`。",
    "schema.policyResourceType": "仅 action=listPolicy。按资源类型过滤，当前仅支持 `policy`，对齐 CLI `tcb policy list --resource-type policy`。",
    "schema.resourceType": "目标资源类型。`securityRule` 的具体语义依赖这个值；`noSqlDatabase` 使用集合安全规则，`function` 与 `storage` 也有各自独立的安全规则语义，不要套用 NoSQL 规则语法。",
    "schema.securityRule":
      "资源类型特定的规则内容，详细语义依赖 `resourceType`。当 `resourceType=\"noSqlDatabase\"` 且 `permission=\"CUSTOM\"` 时，应传文档数据库安全规则 JSON（文档型数据库规则：`https://docs.cloudbase.net/database/security-rules`）；键通常为 `read` / `create` / `update` / `delete`，值为表达式。" +
      "重要：`create` 规则验证写入数据，此时文档尚不存在，不能使用 `doc.*`；`read` / `update` / `delete` 规则可使用 `doc.*` 引用已有文档字段。" +
      "不要把 `doc._openid`、`auth.openid`、查询条件子集校验或 `create` / `update` / `delete` 模板误用于 `function`、`storage` 或 `sqlDatabase`。" +
      '如需配置 `function` 或 `storage`，请改查官方安全规则文档：云函数 `https://docs.cloudbase.net/cloud-function/security-rules`，云存储 `https://docs.cloudbase.net/storage/security-rules`。示例：{"read":"auth.uid != null","create":"auth.uid != null && auth.loginType != "ANONYMOUS"","update":"auth.uid != null && doc._openid == auth.openid","delete":"auth.uid != null && doc._openid == auth.openid"}',
    "schema.roleIdentity": "角色标识符（字母/数字/_-:@.），action=createRole 时必填，用于程序化引用角色",
    "schema.policyIds": "策略 ID 列表（当前不支持直接按 ID 绑定，请改传 policies 详情对象）",
    "schema.regoContent": "仅 action=setPolicy。用户 OPA Rego 全文，必须以 `package authz.user` 开头，对齐 CLI `tcb policy set <regoContent>`。",
    "schema.confirm": "仅 action=setPolicy。设置 Rego 后会立即禁用旧网关鉴权，必须显式传 confirm=true（对齐 CLI 确认提示）。",
  },
  {
    queryTitle: "Query CloudBase permissions and user config",
    pgUsesRls:
      "This is a PostgreSQL environment: it has no legacy resource permissions or role store, so {action} is unavailable. Access control on PG is expressed with RLS (row-level security) and OPA policy.",
    pgUsesRlsQueryReason:
      "Read the PG environment's OPA user policy (authz.user.rego).",
    pgUsesRlsWriteReason:
      "Write the PG environment's OPA user policy; for table-level permissions run CREATE POLICY via managePgDatabase.",
    queryDescription:
      "Query CloudBase permissions and user config: resource permissions (database/functions/buckets etc.), role list/detail, app user list/detail, and gateway OPA authorization policies.\n\nExamples:\n- List legacy gateway policies: `action=\"listPolicy\"` (an empty list only means \"no policy\" when the query really ran; on PG / OPA engine environments the query is skipped and returns `skipped=true` with an empty list, which does **not** mean there is no policy — use getPolicy instead)\n- Read user Rego: `action=\"getPolicy\"`; platform extension policy: `action=\"getPolicy\", extension=true`\n\n📌 Cross-backend boundary note: before calling, check `EnvInfo.RuntimeBackends` via `queryEnv(action=\"info\", envId=...)`. `resourceType=\"noSqlDatabase\"` queries CloudBase NoSQL collection rules, which are a separate mechanism from row-level security (RLS) on CloudBase PostgreSQL (PG) tables — in the same PG environment, if NoSQL collections are still in use, querying them with this tool **remains valid**. To query PG table RLS, use `queryPgDatabase(action=\"sql\", sql=\"SELECT * FROM pg_policies WHERE tablename=...\")` instead. This tool does not cover MySQL permissions.\n\n⚠️ PostgreSQL environments: the platform `DescribeResourcePermission` API rejects PG environments outright. When `resourceType=\"function\"`, this tool automatically falls back to the Manager SDK `describeEnvAuthzConfig` (aligned with CLI `tcb policy get`, reading `authz.user.rego`). For explicit OPA policies use `listPolicy` / `getPolicy`.\n\n⚠️ Role actions (`listRoles` / `getRole`) are rejected outright by the platform on **PostgreSQL environments** (`The current API does not support PostgreSQL type environments.`). This is a platform capability boundary, not a configuration problem: this tool short-circuits with `nextActions` instead of calling the platform, so **do not keep retrying on PG**; use RLS (`managePgDatabase(action=\"execute\")` with `CREATE POLICY`) or the console to manage permissions instead.",
    manageTitle: "Manage CloudBase permissions and user config",
    manageDescription:
      "Manage CloudBase permissions and user config: modify resource permissions (database/functions/buckets etc.), role management, member/policy add & remove, app user CRUD, and setting gateway OPA Rego policies.\n\nExamples:\n- Set a bucket to private: `action=\"updateResourcePermission\", resourceType=\"storage\", resourceId=\"bucket-name\", permission=\"PRIVATE\"`\n- Open a cloud function to anonymous/unauthenticated access (PG goes through OPA): `action=\"updateResourcePermission\", resourceType=\"function\", resourceId=\"myFn\", permission=\"CUSTOM\", securityRule='{\"invoke\":true}'`\n- Set user Rego directly: `action=\"setPolicy\", regoContent=\"package authz.user\\n\\ndefault allow := false\\n\", confirm=true` (⚠️ immediately disables legacy gateway authorization)\n\nNote: `createUser` / `updateUser` are environment-side app user management capabilities, suitable for test accounts, administrators, or pre-provisioned users; they should not replace the Web SDK signup form in the browser. For frontend username/password signup use `auth.signUp({ username, password })` and for login `auth.signInWithPassword({ username, password })`. Creating username/password users directly in the browser with `auth.signUp` depends on SDK/provider support and must be verified before use; if unsupported, go through a backend or management API boundary and never expose keys in the browser. The detailed semantics of `securityRule` depend on `resourceType`: `doc._openid`, `auth.openid`, query-condition subset validation, and the `create` / `update` / `delete` JSON templates only apply to document database security rules with `resourceType=\"noSqlDatabase\"`; when configuring `function` or `storage`, refer to their official security rule docs instead of reusing NoSQL templates.\n\n📌 Cross-backend boundary note: before calling, check `EnvInfo.RuntimeBackends` via `queryEnv(action=\"info\", envId=...)`:\n- `resourceType=\"noSqlDatabase\"` only affects CloudBase NoSQL document database collections; row-level permissions of CloudBase PostgreSQL (PG) tables are **not** controlled by it — for PG tables use RLS instead: run `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` and `CREATE POLICY ...` via `managePgDatabase(action=\"execute\", confirm=true)`. In the same PG environment, if NoSQL collections are still in use, continuing to use `noSqlDatabase` rules for those **collections** is correct — it does not mean \"this tool is disabled on PG environments\".\n- `resourceType=\"storage\"` controls NoSQL/COS bucket ACLs; PG `pgstore` buckets are not covered by this `resourceType`.\n- This tool does not cover MySQL; for MySQL database permissions use MySQL's own GRANT/REVOKE statements (via `manageMysqlDatabase`).\n\n⚠️ PostgreSQL environments: the platform `ModifyResourcePermission` API rejects PG environments outright. When `resourceType=\"function\"`, this tool automatically falls back to the Manager SDK `modifyEnvAuthzConfig` (writing `authz.user.rego`). `securityRule` accepts a full Rego document (`package authz.user`) or `'{\"invoke\":true}'` (auto-generates a policy allowing anonymous/unauthenticated calls to functions). Setting Rego replaces the environment-wide user policy document (it applies to the whole environment, not a single function/resource); legacy gateway authorization is disabled immediately and never rolls back, same as the CLI. Prefer `action=\"setPolicy\"` for explicit OPA policies.\n\n⚠️ Role actions (`createRole` / `deleteRoles` / `updateRole`) are rejected outright by the platform on **PostgreSQL environments** (`The current API does not support PostgreSQL type environments.`). This is a platform capability boundary, not a configuration problem: this tool short-circuits with `nextActions` instead of calling the platform, so **do not keep retrying on PG**; use RLS (`managePgDatabase(action=\"execute\")` with `CREATE POLICY`) or the console to manage permissions instead.",
    writeVerificationHint:
      "For collections with backend permission control like {resourceId}, after the frontend calls .doc(id).update() / .doc(id).remove(), do not just check that no exception was thrown. Explicitly verify that updated / deleted in the result is greater than 0; if result.code or result.message exists, or updated / deleted is 0, treat it as a real failure and propagate the error.",
    permissionPropagationHint:
      "Right after updating security rules for {resourceId}, backend permissions usually take effect within a few seconds to about 30 seconds. If an immediate real write still returns DATABASE_PERMISSION_DENIED, wait a few seconds and retry the same .doc(id).update() / .doc(id).remove() with the same login state; do not wait blindly for minutes, do not immediately rewrite the rules repeatedly, and do not treat an old rejection during the short propagation window as evidence that the rule expression is still wrong.",
    validateRegoEmpty: "action=setPolicy requires non-empty regoContent (aligned with CLI `tcb policy set <regoContent>`).",
    validateRegoPackage: "The Rego policy must start with `package authz.user` (see https://docs.cloudbase.net/cli-v1/policy/management ).",
    validateRegoBraces: "Unbalanced braces in the Rego policy ({={open}, }={close}). Check the syntax before calling setPolicy.",
    regoInputRequired:
      "PostgreSQL environments manage HTTP/function gateway auth via OPA Rego " +
      "(same as CLI `tcb policy set`), not ModifyResourcePermission / function security-rule JSON. " +
      "Pass either:\n" +
      "1) permission=\"CUSTOM\" with securityRule as a full Rego document starting with `package authz.user`, or\n" +
      "2) permission=\"CUSTOM\" with securityRule='{\"invoke\":true}' to generate a public-functions allow policy.\n" +
      "See https://docs.cloudbase.net/cli-v1/policy/management",
    managerNoDescribeEnvAuthz: "Current @cloudbase/manager-node does not expose permission.describeEnvAuthzConfig. Upgrade manager-node (>= 5.5.5) to align with CLI tcb policy get.",
    managerNoModifyEnvAuthz: "Current @cloudbase/manager-node does not expose permission.modifyEnvAuthzConfig. Upgrade manager-node (>= 5.5.5) to align with CLI tcb policy set.",
    managerNoDescribeResourcePolicyList: "Current @cloudbase/manager-node does not expose permission.describeResourcePolicyList. Upgrade manager-node (>= 5.5.5) to align with CLI tcb policy list.",
    pgModifyUnsupported:
      "PostgreSQL environments do not support ModifyResourcePermission. " +
      "Align with CLI `tcb policy set`: use permission=\"CUSTOM\" and pass OPA Rego " +
      "(package authz.user) or securityRule='{\"invoke\":true}' for public functions. " +
      "Underlying error: {message}",
    mustBeArray: "{label} must be an array",
    roleLookupNote:
      "If you need app-level admin override (e.g. in a CMS, admins can edit all articles while editors can only edit their own), a CUSTOM rule is usually required. A verified pattern is: make the role collection's document primary key auth.uid itself, and in the article permission write get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid. If the existing schema already has users / profiles / user_roles, reuse the one that exists and can be fetched directly via _id == auth.uid with get(); do not mistakenly write the collection obtained by a where({ uid }) query as get(`database.users.${auth.uid}`).",
    recommendedClientWritePattern:
      "For CMS articles using CUSTOM rules with app-level admin override, the frontend can keep using db.collection('{resourceId}').doc(id).update(...) / remove(...). The key is that the security rule uses the verified pattern: get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid, and the article document must actually contain the authorId field.",
    createRuleSummary: "The create rule should not reference doc.*, because the document does not exist yet at create time.",
    createRuleDetail:
      "CloudBase's create rule validates the written data (request.data); the document does not exist yet, so doc.* is unavailable. " +
      "Change the create rule to use only auth.* checks (e.g. auth.uid != null && auth.loginType != 'ANONYMOUS'), " +
      "or write the owner field (e.g. _openid / authorId) into request.data at write time, then validate with request.data._openid == auth.openid in the create rule. " +
      "read / update / delete rules may use doc.* to reference existing document fields, and the client's query conditions must be a subset of the rule constraints (e.g. _openid: '{openid}').",
    docIdWriteSummary: "The current security rule may be rejected by the backend in document-id write scenarios.",
    docIdWriteDetail:
      "Such rules are often written incorrectly in owner-only collections, but for the CMS article scenario where \"admins can edit all articles and editors can only edit their own\", the verified approach is to keep doc.authorId and do admin override through a separate role collection: get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid. Do not default to where(...), and do not rewrite the same-collection owner check as ``get(`database.collection.${doc._id}`)``.",
    invalidGetPathSummary: "The get() path should only contain the collection and documentId; do not concatenate field names into the path string.",
    invalidGetPathDetail:
      "Write ``get(`database.collection.${doc._id}`).fieldName`` instead of embedding the field name in the path. Security rule expressions do not support concatenating the get() path with +: a rule such as get('database.collection.' + doc._id) is rejected with rule invalid when the rule is saved, so use a backtick template literal. However, for CMS article permissions, do not treat a same-collection document as the default first choice; the more robust pattern is reading a separate role collection: ``get(`database.user_roles.${auth.uid}`).role == 'admin' || doc.authorId == auth.uid``.",
    templateLiteralSummary: "${...} inside a quoted string is understood by the engine, but the official form is a backtick template literal.",
    templateLiteralDetail:
      "Prefer ``get(`database.user_roles.${auth.uid}`).role == 'admin'``. What actually breaks is not ${...} but two other spellings: a bare quoted literal with no ${...} (e.g. get('database.admin_locks.article_lock'), which returns 500 at request time), and a concatenated path such as get(`database.user_roles.${auth.uid}`) (rejected with rule invalid when the rule is saved). For rules needing app-level admin override like CMS articles, prefer the user_roles + doc.authorId pattern.",
    bucketMissing: "Storage bucket {bucket} does not exist",
    bucketsMissing: "The following storage buckets do not exist: {buckets}",
    paramRequired: "{param} is required when action={action}",
    getResourcePermissionParamsRequired: "resourceType and resourceId are required when action=getResourcePermission",
    getUserParamsRequired: "uid or username is required when action=getUser",
    updateResourcePermissionParamsRequired: "resourceType, resourceId, and permission are required when action=updateResourcePermission",
    createRoleParamsRequired: "roleName and roleIdentity are required when action=createRole",
    createUserParamsRequired: "username and password are required when action=createUser",
    policyIdsUnsupported: "action={action} does not support policyIds yet. Pass policies instead; each item must at least contain ResourceType and Resource.",
    policiesRequired: "policies is required when action={action}; each item must at least contain ResourceType and Resource.",
    setPolicyConfirmRequired: "action=setPolicy immediately disables legacy gateway authorization (aligned with CLI `tcb policy set`); you must explicitly pass confirm=true.",
    getResourcePermissionSuccess: "Resource permission retrieved successfully",
    getResourcePermissionFallbackSuccess: "Resource permission retrieved successfully (PostgreSQL environment fell back to describeEnvAuthzConfig / tcb policy get)",
    listResourcePermissionsSuccess: "Resource permission list retrieved successfully",
    listResourcePermissionsFallbackSuccess: "Resource permission list retrieved successfully (PostgreSQL environment fell back to describeEnvAuthzConfig / tcb policy get)",
    listResourcePermissionsEmpty:
      "This environment has no resources of type {resourceType}, so the permission list is empty. This is not insufficient permission and not a malformed query.",
    emptyNoSqlOnPgHint:
      "PostgreSQL environments have no NoSQL collections; manage permissions with row-level security (RLS): inspect existing policies with queryPgDatabase(action=\"sql\", sql=\"SELECT * FROM pg_policies\"), and add policies with managePgDatabase(action=\"execute\") running CREATE POLICY.",
    listRolesSuccess: "Role list retrieved successfully",
    getRoleSuccess: "Role details retrieved successfully",
    listUsersSuccess: "App user list retrieved successfully",
    getUserSuccess: "App user details retrieved successfully",
    listPolicyNote: "The query really ran and returned zero gateway entries: this environment still uses the legacy authpolicy engine and has no gateway policy entries. Identity-side authorization (roles) is not part of this list — use action=listRoles when you need it.",
    listPolicySkippedNote: "No request was sent (PG environment or authz_engine=opa). skipped=true with an empty list does NOT mean this environment has no authorization policy. Read action=getPolicy for the user layer and action=getPolicy with extension=true for the platform-injected layer before drawing any 403 / permission conclusion.",
    listPolicyNoData: "The policy list response carries no policy data (neither `PolicyList` nor `Total` is present), so policy existence cannot be determined (this is NOT zero policies). Retry; if it persists, upgrade CloudBase MCP.",
    listPolicyReadUserRego: "Read the user Rego layer (authz.user.rego); it participates in authorization on PG / OPA environments",
    listPolicyReadExtensionRego: "Read the platform-injected Rego layer (authz.platform.extension.rego, read-only) with getPolicy + extension=true",
    listPolicySuccess: "Gateway authorization policy list retrieved successfully",
    getPolicyExtensionSuccess: "Platform extension OPA policy retrieved successfully (authz.platform.extension.rego)",
    getPolicySuccess: "User OPA policy retrieved successfully (authz.user.rego)",
    updateResourcePermissionSuccess: "Resource permission updated successfully",
    updateResourcePermissionFallbackSuccess: "Resource permission updated successfully (PostgreSQL environment fell back to modifyEnvAuthzConfig / tcb policy set)",
    createRoleSuccess: "Role created successfully",
    updateRoleSuccess: "Role updated successfully",
    deleteRolesSuccess: "Roles deleted successfully",
    createUserSuccess: "App user created successfully",
    updateUserSuccess: "App user updated successfully",
    deleteUsersSuccess: "App users deleted successfully",
    setPolicySideEffect: "Setting authz.user.rego replaces the environment-wide user policy document (it applies to the whole environment, not a single function/resource); legacy gateway authorization is disabled immediately and never rolls back, while the platform-injected layer is untouched. Read the current policy with getPolicy first.",
    setPolicySuccess: "User OPA Rego policy set successfully (legacy gateway authorization is now disabled)",
    "schema.extension": "Used only when action=getPolicy. Set true to read the platform policy configured specifically for this environment (authz.platform.extension.rego); the default false reads the user policy (authz.user.rego). Aligned with CLI `tcb policy get --extension`.",
    "schema.policyResourceType": "Used only when action=listPolicy. Filters by resource type; currently only `policy` is supported. Aligned with CLI `tcb policy list --resource-type policy`.",
    "schema.resourceType": "Target resource type. The exact semantics of `securityRule` depend on this value. `noSqlDatabase` uses collection security rules, while `function` and `storage` each have distinct security rule semantics; do not apply NoSQL rule syntax to them.",
    "schema.securityRule":
      "Resource-type-specific rule content whose semantics depend on `resourceType`. When `resourceType=\"noSqlDatabase\"` and `permission=\"CUSTOM\"`, pass document database security rules as JSON (see `https://docs.cloudbase.net/database/security-rules`); keys are typically `read`, `create`, `update`, and `delete`, with expressions as values. " +
      "Important: a `create` rule validates incoming data before the document exists, so it cannot use `doc.*`; `read`, `update`, and `delete` rules may reference existing fields with `doc.*`. " +
      "Do not apply `doc._openid`, `auth.openid`, query-condition subset validation, or `create` / `update` / `delete` templates to `function`, `storage`, or `sqlDatabase`. " +
      'For `function` or `storage`, consult the official security rule documentation instead: functions at `https://docs.cloudbase.net/cloud-function/security-rules` and storage at `https://docs.cloudbase.net/storage/security-rules`. Example: {"read":"auth.uid != null","create":"auth.uid != null && auth.loginType != "ANONYMOUS"","update":"auth.uid != null && doc._openid == auth.openid","delete":"auth.uid != null && doc._openid == auth.openid"}',
    "schema.roleIdentity": "Role identifier using letters, numbers, or _-:@. Required when action=createRole and used to reference the role programmatically.",
    "schema.policyIds": "Policy ID list. Direct binding by ID is not currently supported; pass policy detail objects through policies instead.",
    "schema.regoContent": "Used only when action=setPolicy. Full user OPA Rego document; it must begin with `package authz.user`. Aligned with CLI `tcb policy set <regoContent>`.",
    "schema.confirm": "Used only when action=setPolicy. Setting Rego immediately disables legacy gateway authorization, so confirm=true must be passed explicitly, matching the CLI confirmation prompt.",
  },
);
