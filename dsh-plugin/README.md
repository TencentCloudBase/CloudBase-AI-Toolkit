# @cloudbase/dsh-plugin

> **在 DeepSeek Harness 里，从一句话到可用的全栈应用。**
>
> 你在 DSH 里 vibecoding 时，最烦的事是什么？模型很聪明，但写完代码没地方跑——数据库要开控制台建、文件要自己传、部署要切去另一个网站。**一离开对话，心流就断了。**
>
> `@cloudbase/dsh-plugin` 把 CloudBase 后端搬进 DSH：
>
> - **数据库**：文档库和 PostgreSQL，对话里建表和查询
> - **存储与认证**：上传文件，配置登录
> - **前后端部署**：前端托管和后端部署，拿到可访问地址
>
> 你的模型（DeepSeek / Claude / 随便换）、你的后端（自己的 CloudBase 环境）、你的数据（本地会话 + 自己数据库）。

CloudBase backend for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Compatible with **DSH `>=0.1.0-rc.6 <0.5.0`** (verified on `0.2.x` / `0.3.x`, covers `0.4.x`; declared as `engines.dsh` and enforced by DSH 0.2.1+) · Node `>=18` · MCP tools pinned to `@cloudbase/cloudbase-mcp@2.39.2` (overridable via `CLOUDBASE_MCP_COMMAND` / `CLOUDBASE_MCP_ARGS`).

## 安装

**Web UI（含工具卡片）：**

```bash
curl -fsSL https://raw.githubusercontent.com/TencentCloudBase/CloudBase-AI-Toolkit/main/dsh-plugin/scripts/install.sh | bash
```

或手动：

```bash
dsh plugin --profile web add @cloudbase/dsh-plugin
# pnpm ≥9 默认禁止依赖 install 脚本（protobufjs 会失败）
echo "enable-scripts=true" >> ~/.dsh/profiles/web/.npmrc
(cd ~/.dsh/profiles/web && pnpm install)
# UI 插件需要重建 DSH web 前端
pnpm --dir "$(dirname "$(dirname "$(command -v dsh)")")" run build:web || true
dsh --profile web
```

**Headless（只要 MCP 工具，不要前端构建）：**

```bash
dsh plugin --profile headless add @cloudbase/dsh-plugin
dsh --profile headless "列出所有 mcp__cloudbase__ 工具"
```

## 登录（device-code，无需 API Key）

插件不传任何 CloudBase env、不传 API Key，登录走 cloudbase-mcp 自身的 device-code 流程（本机已有 `tcb login` 登录态时直接复用）。无登录态时，对模型说：

> 调用 `mcp__cloudbase__auth`，`action=start_auth`，`authMode=device`，把 verification URL 给我。

浏览器授权一次后登录态持久化。再用 `mcp__cloudbase__auth`（`action=set_env`）选择环境，后续工具自动使用该环境。

## 功能

| 能力 | 说明 |
|---|---|
| MCP 桥 | 在对话里调用 CloudBase 工具（`mcp__cloudbase__*`） |
| DataTableCard | `queryPgDatabase` / `queryMysqlDatabase` / `readNoSqlDatabaseContent` 结果表格：分页、排序、复制 JSON、导出 CSV |
| DeployPreviewCard | `manageHosting` upload 后 iframe 预览真实域名 + 打开按钮 |
| 交付物行 | 会话尾部展示产物路径 + 域名 |
| Sites skill | downloadTemplate(react) → Vite → 建表 → manageHosting → 域名 |

工具调用的审批策略由 **DSH 宿主及其预设（preset）决定**，插件本身不强制覆盖宿主审批；在 Web UI 中，插件对 5 类数据库写操作卡片（`managePgDatabase` / `manageMysqlDatabase` / `writeNoSqlDatabaseStructure` / `writeNoSqlDatabaseContent` / `executeWriteSQL`）提供前端确认呈现并将执行指令注入会话，其余工具（如 `manageStorage` / `callCloudApi`）遵循宿主当前预设。

## 注意事项

1. **pnpm v9+ 默认禁止依赖 install 脚本**：必须 `enable-scripts=true` 后再 `pnpm install`（一键脚本已包含此步）。
2. **Web UI 插件要重建 DSH web 前端**：装完看不到卡片时，从 DSH 安装目录执行 `pnpm run build:web` 再重启；Headless 不需要。
3. **首次 npx 拉包可能 10–90s**：headless 首轮工具列表可能为空，重试即可。
4. **不要给插件配置 `CLOUDBASE_API_KEY`**：无效 Key 会挡住 device-code 登录。登录与环境选择全部走 `mcp__cloudbase__auth`。
5. **技能由插件注册，不拷进 `~/.dsh/skills`**。环境用 `auth` 的 `set_env` 绑定，用 `action=status` 查看。插件不会按会话自动改环境。

## 来源与权限

这个包由 TencentCloudBase 发布，源码在 [CloudBase-AI-Toolkit](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/tree/main/dsh-plugin)，按 MIT 许可开放。

工具会在你的工作区里建文件、改代码、上传部署产物，并访问你自己的 CloudBase 环境。工具审批由 DSH 宿主预设控制（插件 Web UI 仅对 5 类数据库写操作卡片做前端确认，不绕过也不替代宿主审批）。插件默认启动固定版本的 `@cloudbase/cloudbase-mcp@2.39.2`（可通过环境变量 `CLOUDBASE_MCP_COMMAND` 与 `CLOUDBASE_MCP_ARGS` 覆盖为本地可执行文件），且不会把 `CLOUDBASE_API_KEY` 或代理设置传进去。若遇更高版本 DSH alpha 超出 `engines.dsh` 范围，可等新版发版或按 DSH 提示临时授予 `dsh plugin allow-version`。

凭据只存本机：复用 `tcb login` 的登录态，或放在 `~/.dsh/.credentials.yaml`（权限 600）。插件不上传密钥。

## 开发

```bash
cd dsh-plugin
npm install
npm test          # vitest 单测
npm run build     # dist/index.js（Host）+ dist/client.js（Web ModuleLoader factory）
npm run e2e:live     # 需要网络 + 本机 tcb 登录态
npm run verify:host  # 需要 DSH_BIN；在临时环境里装一次、看配置与工具、卸载，再试升级后用户配置还在
```

CI 每天会拿 DSH 的最新版再跑一遍 `verify:host`，结果记在 workflow 运行记录里。新版本超出声明范围时会直接报失败，提醒重新验一遍再决定要不要放宽范围。

除 peer（cordis / react）外运行时 0 依赖。

## License

MIT

---

# English

CloudBase backend for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Database, storage, authentication, and frontend/backend deployment from chat, through the CloudBase MCP tools.

## Install

**Web UI:**

```bash
curl -fsSL https://raw.githubusercontent.com/TencentCloudBase/CloudBase-AI-Toolkit/main/dsh-plugin/scripts/install.sh | bash
```

**Headless (MCP bridge only, no frontend rebuild):**

```bash
dsh plugin --profile headless add @cloudbase/dsh-plugin
```

## Login

No env and no API key are forwarded — login goes through cloudbase-mcp's device-code flow (reuses local `tcb login` state). If unsigned, ask the model to call `mcp__cloudbase__auth` with `action=start_auth`, `authMode=device`, then pick an environment with `action=set_env`.

## Notes

1. pnpm v9+ blocks dependency install scripts — set `enable-scripts=true` first (the one-shot script handles this).
2. Web UI plugins require rebuilding the DSH frontend: `pnpm run build:web` in the DSH install dir. Headless does not.
3. First `npx` fetch can take 10–90s; retry the headless turn if tools are missing.
4. Never configure `CLOUDBASE_API_KEY` — an invalid key blocks device-code login.
5. The CloudBase skill is registered by the plugin and is not copied into `~/.dsh/skills`. Bind an environment with `auth` `set_env`, and inspect it with `action=status`. The plugin does not rebind the environment when the chat session changes.

## Privacy

Credentials stay local (tcb login state or `~/.dsh/.credentials.yaml`, mode 600). The plugin does not upload secrets.

## License

MIT
