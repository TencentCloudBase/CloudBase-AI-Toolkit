# CloudRun storage mounts and PG storage

Read this when a task mentions `VolumesConf`, 存储挂载, 持久化, 对象存储, CFS, `queryPgStorage`, or when a deployed app writes files to a local directory.

Official docs: [挂载对象存储](https://docs.cloudbase.net/run/deploy/configuring/storage/cos) · [挂载文件存储](https://docs.cloudbase.net/run/deploy/configuring/storage/cfs) · [临时存储](https://docs.cloudbase.net/run/deploy/configuring/storage/local) · [PG 模式云存储概述](https://docs.cloudbase.net/storage/pg/introduce)

## 先决策：要挂目录，还是要读写 PG 存储？

**`VolumesConf` 挂的是真实 COS 桶或 CFS 文件系统，跟环境的 `RuntimeMode` 无关。PG 模式云存储的 bucket 是 `storage.buckets` 表的一行，不能挂。**

| 维度 | 挂载（COS / CFS） | PG 模式云存储（pgstore） |
| --- | --- | --- |
| 实体 | 真实 COS 桶名（如 `xxx-appid`）/ CFS 实例 | `storage.buckets` 的一行，`id` 即 `bucketId`（如 `avatars`），口语说的「虚拟 bucket」 |
| 访问方式 | 容器内路径读写；COS 直连，CFS 走 NFS | Storage API：`app.storage.from(bucketId)` / PG 存储 HTTP API |
| 权限 | 连接密钥（`KeyID`，腾讯云 API 密钥）；CFS 还要 VPC | `storage.objects` / `storage.buckets` 上的 RLS Policy |
| 元数据 | 无平台侧元数据 | Storage API 在事务里写 `storage.objects`，并做 RLS 校验 |
| 与 `RuntimeMode` | 无关，PG 环境同样能挂 | 仅 PG 环境 |
| 典型用途 | 程序写本地数据目录、静态资源、日志与备份、跨实例共享 | 用户上传、头像、附件、需要按用户授权的文件 |

🔴 **两条路不能混。** PG 模式所有读写统一经由 Storage API，由它协调 `storage.objects` 元数据与 COS 对象；`protect_delete` 触发器还会阻止直接删元数据行。用 COS 挂载直连读写会绕过 RLS 和元数据，产生「COS 有文件、`storage.objects` 无记录」的孤儿对象。**要读写 pgstore bucket 就改应用代码，不做挂载；要挂本地目录就用真实桶或 CFS，不指望它出现在 `app.storage` 里。**

## `VolumesConf` 的 Type 与必填字段

控制台把存储类型分三项（`VolumesTypeOptions`）：`COS`（云开发对象存储）、`TencentCOS`（腾讯云对象存储）、`CFS`（文件存储）。卷字段进 `serverConfig.VolumesConf`，控制台创建服务时原样塞进 ServerConfig，更新时提交成 `{Key: "VolumesConf", VolumesConf: [...]}`。

| `Type` | 必填字段 | 可选 | 前置资源 |
| --- | --- | --- | --- |
| `COS` | `BucketName`, `SrcPath`, `DstPath`, `KeyID` | `Endpoint`（默认 `cos.ap-shanghai.myqcloud.com`） | 真实 COS 桶 + 连接密钥 |
| `TencentCOS` | 同上，桶名手填 | 同上 | 外部腾讯云 COS 桶 + 连接密钥 |
| `CFS` | `InstanceId`, `MountIP`, `SrcPath`, `DstPath`, `ReadOnly` | — | 同地域 VPC/子网、CFS 文件系统与挂载点，先配 `serverConfig.VpcConf` |

另有**临时存储**：实例销毁即丢，不是 `VolumesConf` 的 Type，不能用来做持久化。

字段从哪来：

- **`BucketName`**：`queryEnv(action="info")` → `EnvInfo.Storages[0].Bucket`；`Bucket` 为空且 `ExternalStorage.BucketName` 存在时是共享桶（BasePath 由 CloudBase 处理），取 `ExternalStorage.BucketName`。控制台 `useTcbBucketName()` 用同一逻辑，且**没有 PG 判定**。PG 环境通常仍带这个 legacy 真实 COS 桶（`env.ts` 的 `RuntimeModeHints` 称它 "NOT a valid pgstore target"），作为 pgstore 目标不合法，作为 COS 挂载目标合法。
- **`KeyID`**：控制台「资源连接 > 连接管理」或「存储挂载 > 新增连接密钥」里的腾讯云 API 密钥 ID（`authTypeCode="cloud-api"`）；底层是 `tcb/GetUserKeyList` / `CreateUserKey`。MCP 没有编排好的取密钥工具，**不要由 AI 落盘 AK/SK**，让人在控制台加好后取 ID。
- **CFS 的 `InstanceId` / `MountIP`**：`cfs/DescribeCfsFileSystems`（带 `vpcId` + `Protocol=NFS`）列文件系统，`cfs/DescribeMountTargets` 取挂载点。`cfs` 在 `callCloudApi` 白名单内。

## `DstPath` 规则

- `SrcPath` 是 COS 目录 / CFS 源路径（默认 `/`），`DstPath` 是**容器内挂载位置**（默认 `/mnt`）。镜像文档里 `-v host:container` 的 container 路径对应 `DstPath`。
- 不能挂：`/`、`/proc`、`/sys`、`/dev`、`/var/run`、`/app/cert`（控制台 `ExcludedDstPath`）。
- 改 `volumesConf` 会触发新版本部署（`needUpdateVersion=true`, `effectVersionTime='newVersion'`），不是原地生效。
- 平台后端支持总计最多 8 卷（COS ≤ 4 + CFS ≤ 4），但控制台 UI 当前仍限 1 项（`ArrayInput maxLength=1`）；通过 API/MCP 配多卷前建议先在目标环境验证。

## 算 / 不算

**算**能填 `BucketName` 的：`queryEnv(action="info")` 返回的真实 COS 桶名、`ExternalStorage.BucketName` 共享桶名、用户明确给出的腾讯云 COS 桶名。

**不算**：`queryPgStorage` 的 `bucket`、`app.storage.from('avatars')` 的 `bucketId`、`INSERT INTO storage.buckets` 里的 `id`。这些是 PG 存储元数据，不是 COS 桶名；填进去云 API 会拒绝或挂错桶。

同理，**算**配置挂载：`manageCloudRun` 传 `VolumesConf` + `DstPath`。**不算**自动创建挂载目录：CFS 实例、COS 桶、连接密钥、VPC 都由人先备好，平台只在部署时把已有资源挂到指定路径。

## MCP 操作链

1. `queryEnv(action="info")` 取 `EnvInfo.Storages[0].Bucket` / `ExternalStorage.BucketName`，顺带看 `RuntimeMode`。
2. 确认 `KeyID`（控制台连接管理），CFS 场景先完成 [vpc-and-database.md](vpc-and-database.md) 的 VPC 流程。
3. `manageCloudRun(action="deploy"|"updateConfig", serverConfig: { VolumesConf: [...] })`；`updateConfig` 走 `tcbr/SubmitServerConfigChangeDiff`，`Items` 里是 `{Key: "VolumesConf", VolumesConf: [...]}`。
   ⚠️ 当前 MCP 的 COS 分支缺 `KeyID`（它被放在 CFS 分支，i18n 还写成「CFS 访问密钥 ID」），CFS 分支的 `MountIP`/`SrcPath`/`ReadOnly` 又错标可选。要一次配全，用 `callCloudApi` 直调 `tcbr/SubmitServerConfigChangeDiff` 传完整 `Items`；`tcbr` 在白名单内，控制台提交走的也是这个接口。
4. `queryCloudRun(action="detail")` 复核 `ServerConfig`，再用 `queryCloudRun(action="getProcessLog")` 验证程序真能读写该目录（两次日志对比，别只看 Pod 起来了）。

**PG 侧要用自有云存储（不挂载）**：`queryPgStorage` 只返回方案、不执行数据面；`buckets` 返回能力摘要而不是真实 bucket 列表；hosted 模式还会拦掉 `createBucket`/`uploadPlan`/`objectInfo`，只剩 `buckets`/`config`。实际链路是 `queryPgStorage(action="createBucket", bucket=...)` 出方案 → `managePgDatabase(action="execute", confirm=true)` 执行 `INSERT INTO storage.buckets` → 配 RLS Policy → `manageAppAuth(action="createApiKey")` 取 service_role token → 应用代码用 SDK / HTTP API 上传。见 `../../postgresql-development-cloudbase/SKILL.md`。

## 平台对 `KeyID` 的校验

`Type=COS` 不带 `KeyID` 提交 `tcbr/SubmitServerConfigChangeDiff` 会被服务端 precheck 拒绝：`cos volume KeyID must be non-empty`。填一个不存在的 ID，请求会失败，因为 CloudBase storage mount service 无法为该 `KeyID` 解析出 SecretId/SecretKey。平台按 `KeyID` 从 CloudBase storage mount service（连接管理）取真实的 SecretId/SecretKey，用来给 COS 请求签名；服务配置里只存这个引用 ID，密钥本体不进 `VolumesConf`。所以 `KeyID` 不是可选装饰，是 COS 直连的凭据入口；CFS 走 NFS / VPC 内网，不需要它。

`cloud-api` 密钥模板（`tcb/GetUserKeyTemplateList`，AuthType=32）要求 `SecretId` 与 `SecretKey`（password）。创建密钥必须由人在控制台提交真实 AK/SK，AI 不生成、不落盘、不回显这些值。`tcb/GetUserKeyList` 返回 0 条时，先让人加连接密钥，再配挂载；不要反复用猜测的 ID 试提交。

## 常见错法

- 拿 `queryPgStorage` 的 `bucket` 或 `bucketId` 填 `VolumesConf.BucketName`。
- 以为 PG 环境没有 `EnvInfo.Storages[]` 就跳过 COS 挂载，转头去让程序直连 COS 桶、丢掉 `KeyID`。
- 照镜像文档里的 `-v` 直接写 `VolumePath`（不存在的字段），嵌套字段白名单会在本地抛错；正确字段是 `DstPath`。
- 把 `SrcPath` / `DstPath` 当成一对可互换的路径：`SrcPath` 在存储侧，`DstPath` 在容器内。
