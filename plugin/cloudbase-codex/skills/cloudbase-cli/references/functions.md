# Functions — CloudBase CLI

Deploy, update, debug, and manage cloud functions (云函数) via `tcb function` commands (`fn` is kept as a compatibility alias).
Covers both Event Functions (普通云函数) and HTTP Functions (HTTP 云函数).

## When to Use

- Deploy or update cloud functions from terminal / CI pipeline
- Query function logs, diagnose runtime errors
- Manage triggers (timer/定时触发器), layers, versions
- Inject secrets / environment variables
- Batch deploy via `cloudbaserc.json`

## Do NOT use for

- Calling functions from client code (web/miniprogram) → use `cloud-functions` skill
- CloudRun container deployments → use `references/cloudrun.md`
- SDK-based in-app function invocation → use `@cloudbase/js-sdk`
- Console UI operations

## Command Quick Reference

| Task | Command |
|------|---------|
| List all functions (列出函数) | `tcb function list` |
| Function detail (查看详情) | `tcb function detail <name>` |
| Deploy all functions | `tcb function deploy --all` |
| Deploy single Event Function | `tcb function deploy <name>` |
| Deploy HTTP Function | `tcb function deploy <name> --httpFn` |
| Deploy HTTP + WebSocket | `tcb function deploy <name> --httpFn --ws` |
| Deploy a subset | Run `tcb function deploy <name>` once per function |
| Update code only (仅更新代码) | `tcb function code update <name>` |
| Download deployed code | `tcb function code download <name> [dest]` |
| Update config only (仅更新配置) | `tcb config update fn [name]` |
| Invoke remotely (调用函数) | `tcb function invoke <name>` |
| Invoke with params | `tcb function invoke <name> --params '{"key":"val"}'` |
| Run locally (本地调试) | `tcb function run --name <name>` |
| View logs (查看日志) | `tcb logs search --query 'function_name:"<name>"'` |
| View log by RequestId | `tcb logs search --query 'request_id:("<requestId>")'` |
| Create trigger (创建触发器) | `tcb function trigger create <functionName> --trigger-name <t> --cron <cron>` |
| List triggers | `tcb function detail <name>` (triggers are shown in the detail output) |
| Delete trigger | `tcb function trigger delete <functionName> <triggerName>` |
| List layers (层) | `tcb function layer list` |
| Publish version (发布版本) | `tcb function version publish <name> [description]` |
| List versions (版本列表) | `tcb function version list <name> [--limit N] [--offset N]` |
| Delete a version | `tcb function version delete <name> <version>` |
| Get / set traffic split (流量) | `tcb function traffic get <name>` / `tcb function traffic set <name> <v1> <w1> [v2] [w2]` |
| Get / set / delete provisioned concurrency | `tcb function concurrency get <name> [version]` / `set <name> <version> <n>` / `delete <name> <version>` |
| Copy under a new name in the same env | `tcb function copy <name> <newName> -e <envId>` |
| Delete function | `tcb function delete <name>` |

> **CLI 3.11.0 known defect:** `function copy` parses `-t` / `--target` as `target`, but its handler reads `targetEnvId` and falls back to the source environment. Do not use it for cross-environment promotion or add `--force`: it could overwrite a function in the source environment. From reviewed, version-controlled source and target-specific config, deploy and verify the target explicitly:
>
> ```bash
> tcb function deploy my-function -e "$TARGET_ENV_ID"
> tcb function detail my-function -e "$TARGET_ENV_ID"
> ```
>
> This deploys only the named function from local source; it is not a full clone of online state. Check target-specific triggers, permissions, environment variables, versions and traffic separately.

> Always run `tcb function <subcommand> --help` first to check current syntax. `tcb fn …` is a
> compatibility alias for `tcb function …` (the 3.11.0 canonical name is `tcb function`).

> ⚠️ **Renamed / deprecated (命令已改名或废弃，别再用旧写法):**
> - `tcb function list-version` → **`tcb function version list <name>`**
> - `tcb function list-function-versions <name>` → **`tcb function version list <name>`** (deprecated since 3.11.0, removeIn 4.0.0)
> - `tcb function publish-version <name>` → **`tcb function version publish <name> [description]`** (deprecated since 3.11.0, removeIn 4.0.0)
> - `tcb function delete-version <name> <version>` → **`tcb function version delete <name> <version>`** (deprecated since 3.11.0, removeIn 4.0.0)
> - `tcb function get-route` / `config-route` → **`tcb function traffic get` / `tcb function traffic set`** (deprecated since 3.11.0, removeIn 4.0.0)
> - `tcb function get-provisioned-concurrency` / `set-provisioned-concurrency` / `delete-provisioned-concurrency` → **`tcb function concurrency get` / `set` / `delete`** (deprecated since 3.11.0, removeIn 4.0.0)
> - `tcb function config update` → **`tcb config update fn [name]`** (deprecated since 3.0.0, removeIn 4.0.0; the new command additionally supports `--all`, `--timeout`, `--memory`, `--runtime`, `--handler`, `--vpc`)
> - `tcb function log <name>` → **`tcb logs search`** (deprecated since 3.8.7, removeIn 4.0.0; CLS query syntax, see Workflow 3)

---

## Workflow 1: Deploy Functions

Set `ENV_ID` to the confirmed target. In CI or when switching environments, pass `-e` to both the write and its verification; a saved environment is not a substitute.

### Deploy All

```bash
# Reads cloudbaserc.json → deploys every function listed
tcb function deploy --all -e "$ENV_ID"
# Verify
tcb function list -e "$ENV_ID"
```

### Deploy Single Function

```bash
# Event Function（普通云函数）
tcb function deploy my-function -e "$ENV_ID"

# HTTP Function（HTTP 云函数）— requires scf_bootstrap
tcb function deploy my-http-fn --httpFn -e "$ENV_ID"
tcb function detail my-http-fn -e "$ENV_ID"
```

### Deploy Multiple (Selective)

```bash
tcb function deploy func-a -e "$ENV_ID" && tcb function deploy func-b -e "$ENV_ID"
```

### Config-Only Update (仅更新配置，不上传代码)

```bash
# Push cloudbaserc.json function config to the cloud (no code upload)
tcb config update fn my-function

# Override individual fields from the CLI
tcb config update fn my-function --timeout 30 --memory 512

# Batch: push every function listed in cloudbaserc.json
tcb config update fn --all
```

> ⚠️ `tcb function config update <name>` is **deprecated** — use `tcb config update fn`. The old form does not support `--all` / `--timeout` / `--memory` / `--runtime` / `--handler` / `--vpc`.

> ⚠️ **Function type is locked after creation (函数类型创建后不可更改).**
> Cannot change Event → HTTP or vice versa. To switch: delete → recreate.

> ⚠️ **Runtime is locked after creation.** To change (e.g., Nodejs16 → Nodejs18):
> delete the function and create a new one.

> ℹ️ **云函数 V2 后端（`function_v2`）**: 当环境使用 `function_v2` 云函数后端（旧内部代号 CBF）时，函数只提供 `Nodejs24.11`
> 一个运行时，不支持定时触发器，也无需配置执行角色（role）。

### Deploy Modes

| Mode | Flag / Config | Use Case |
|------|--------------|----------|
| COS upload (default) | — | Code < 50 MB, standard deploy |
| ZIP package | `deployMode: "zip"` | Bundled dependencies |
| Image (镜像) | `deployMode: "image"` | Custom runtime, large dependencies |

Additional `function deploy` flags: `--path <path>` (create an HTTP access path), `--runtime <runtime>`,
`--install-dependency <boolean>`, `--code-secret <codeSecret>`, `--dir <dir>` (local function directory), `--force`,
`--metadata-file <path>`.

> ⚠️ **Code encryption (代码加密)**: Once enabled, code cannot be downloaded in console.
> Enable only when you have source control in place.

> ⚠️ **`installDependency` conflict (依赖安装冲突):**
> If `installDependency: true`, the platform installs deps from `package.json` on deploy.
> Do NOT also upload `node_modules/` — they will conflict. Choose one approach.
> For HTTP Functions, `installDependency` is NOT supported; bundle `node_modules` yourself.

---

## Workflow 2: Incremental Update

When only code changed (no config changes):

```bash
tcb function code update my-function
```

To inspect deployed code, download to a **new, empty directory**. Without `dest`, the CLI uses `<project>/<functionRoot>/<name>` (or `<name>-v<version>`). Confirming overwrite deletes the existing directory first; `--yes` does this without prompting.

```bash
tcb function code download my-function ./inspect-latest -e "$ENV_ID"
tcb function code download my-function ./inspect-v3 --fn-version 3 -e "$ENV_ID"
# For encrypted code, the command also takes --code-secret <secret>.
```

When only config changed (timeout, memory, env vars):

```bash
tcb config update fn my-function
```

Typical iteration cycle:

```bash
# 1. Edit code locally
# 2. Push code only
tcb function code update my-function
# 3. Invoke to test
tcb function invoke my-function --params '{"action":"test"}'
# 4. Check logs
tcb logs search --query 'function_name:"my-function"' --timeRange 30m
```

---

## Workflow 3: Debug and Investigate

### Step 1: Query Logs (查询日志)

`tcb function log` is deprecated (since 3.8.7, removeIn 4.0.0). Use `tcb logs search` (CLS query syntax):

```bash
# Recent logs (default: last 1h, 20 entries; --timeRange accepts 30m/1h/6h/1d or an absolute "start,end" range)
tcb logs search --query 'function_name:"my-function"'

# Wider window / more entries (limit max 100)
tcb logs search --query 'function_name:"my-function"' --timeRange 6h --limit 100

# Search for errors (full-text AND)
tcb logs search --query 'function_name:"my-function" AND "Error"'
tcb logs search --query 'function_name:"my-function" AND "timeout"'

# Failures only (aggregate by request_id; 202 = START/END middle state, must be excluded)
tcb logs search --query 'function_name:"my-function" | select request_id, max(status_code) as status_code, max(ret_msg) as ret_msg where status_code>200 AND status_code!=202 AND retry_num=0 group by request_id limit 10'

# For another page, use the printed next command; it preserves the absolute window and envId.
```

Useful cloud-function fields in `--query`: `function_name`, `request_id`, `status_code` (200 = success), `src` (`system` = platform log, `app` = user-code log), `log` (message body), `namespace` (envId), `qualifier` (version, `$LATEST`), `retry_num`.

### Step 2: Get Detailed Log by RequestId

```bash
tcb logs search --query 'request_id:("abc-123-def-456")' --sort asc
```

### Step 3: Invoke and Inspect

```bash
# Remote invoke with test payload
tcb function invoke my-function --params '{"action":"test"}'

# Local run for fast iteration（本地调试）
tcb function run --name my-function --params '{"action":"test"}'
```

### Common Error Patterns

| Symptom | Likely Cause | Fix |
|---------|-------------|-----|
| `MODULE_NOT_FOUND` / 模块未找到 | Missing dependency | Check `package.json`; set `installDependency: true` or bundle `node_modules` |
| `Task timed out` / 超时 | Exceeds timeout | Increase `timeout` in config (max 900s); optimize code |
| `Memory size exceeded` / 内存溢出 | OOM kill | Increase `memorySize` (128–3072 MB); reduce payload |
| `Environment variable not found` | Var not set or overwritten | Check `tcb function detail`; merge env vars on update |
| `Permission denied` / EACCES | VPC or IAM issue | Check VPC config and security group rules |
| `ECONNREFUSED` / network error | Downstream service issue | Verify VPC settings, security groups, endpoint URLs |

---

## Workflow 4: Triggers and Versions

### Timer Trigger (定时触发器 / Cron)

Config in `cloudbaserc.json`:

```jsonc
{
  "functions": [{
    "name": "daily-cleanup",
    "triggers": [{
      "name": "daily-timer",
      "type": "timer",
      "config": "0 0 2 * * * *"  // 每天凌晨2点 (2:00 AM daily)
    }]
  }]
}
```

```bash
# Deploy the trigger (reads functions[].triggers from cloudbaserc.json)
tcb function trigger create daily-cleanup
# Or create one directly from the CLI
tcb function trigger create daily-cleanup --trigger-name daily-timer --cron "0 0 2 * * * *"
# Verify: triggers appear in the function detail (there is no `function trigger list`)
tcb function detail daily-cleanup
# Delete a trigger — both args are POSITIONAL (there is no --name flag)
tcb function trigger delete daily-cleanup daily-timer
```

> Cron format: `秒 分 时 日 月 星期 年` (7 fields — note the leading seconds field).

| Expression | Schedule |
|-----------|----------|
| `0 0 2 * * * *` | 每天 02:00 |
| `0 30 9 * * * *` | 每天 09:30 |
| `0 */5 * * * * *` | 每5分钟 |
| `0 0 2 1 * * *` | 每月1号 02:00 |
| `0 0 18 * * MON-FRI *` | 工作日 18:00 |

### Multi-Environment Cron Deploy Example

```bash
# Deploy cron function to dev, then staging
tcb function deploy daily-cleanup -e env-dev-xxx
tcb function trigger create daily-cleanup -e env-dev-xxx
tcb function detail daily-cleanup -e env-dev-xxx

# Promote only after verifying dev.
tcb function deploy daily-cleanup -e env-staging-xxx
tcb function trigger create daily-cleanup -e env-staging-xxx
tcb function detail daily-cleanup -e env-staging-xxx
```

### Publish a Version

```bash
tcb function version publish my-function "fix login issue"
tcb function version list my-function
tcb function version list my-function --limit 10 --offset 0
tcb function version delete my-function 3 --yes
```

- `version publish <name> [description]` accepts `--metadata-file <path>`: writes the release
  metadata (name / resource type / action / version ref / deploy time / output command) to that
  JSON file, merging by resource if the file already exists. `function deploy --metadata-file`
  uses the same format (identifier `function deploy` / `function version publish`).
- `version delete` refuses `$LATEST` (use `traffic set` to move traffic back instead) and asks for
  confirmation — pass `--yes` in non-interactive runs.

> ⚠️ **Traffic / concurrency (流量与并发) ARE available in the CLI** — do not tell users
> that the console is the only option. Since 3.11.0 they are grouped subcommands:
>
> ```bash
> # Traffic split (weights are integers 0-100; two versions must sum to 100)
> tcb function traffic get my-function
> tcb function traffic set my-function 1 100               # 100% to version 1
> tcb function traffic set my-function 1 80 2 20           # 80% v1 / 20% v2
>
> # Provisioned concurrency (预置并发)
> tcb function concurrency get my-function [version]
> tcb function concurrency set my-function 1 5 --accept-billing
> tcb function concurrency delete my-function 1 --yes
> ```
>
> Traffic rules: version must be `$LATEST` or a positive integer; two-version mode requires both
> weights and a total of 100; `$LATEST` used alone as version1 must have weight 100.
>
> ⚠️ `concurrency set` for the **first enable or an increase** requires `--accept-billing` in
> non-interactive runs (billing confirmation; `--yes` does NOT replace it). Reducing or setting to
> `0` / deleting does not require it. Concurrency values must be non-negative integers.

### Layers (层)

Layers share dependencies across functions — useful for large libraries
(`puppeteer`, `ffmpeg`) that would exceed the code size limit. They can be managed through the CLI
**or** declared in `cloudbaserc.json`.

```bash
# Inspect
tcb function layer list
tcb function layer list --name my-function          # layers bound to one function
tcb function layer list --layer my-layer            # a specific layer alias

# Create / remove
tcb function layer create my-layer --file ./layer.zip --runtime Nodejs18.15,Nodejs16.13
tcb function layer delete                            # delete a layer in this env (interactive pick)

# Bind / unbind use the exact LayerName from layer list, not the create alias.
tcb function layer bind my-function --layer "my-layer_${ENV_ID}" --layer-version 1 -e "$ENV_ID"
tcb function layer unbind my-function --layer "my-layer_${ENV_ID}" -e "$ENV_ID"
tcb function layer sort my-function                  # re-order bound layers (path priority!)

# Download a layer's content
tcb function layer download --dest ./layers
```

`--code-secret <codeSecret>` is available on `list` / `bind` / `unbind` / `sort` for functions whose
code is encrypted.

> ⚠️ **Order matters.** Layer contents are merged into `/opt` in binding order; on conflicts the
> **last** layer wins. Use `tcb function layer sort <name>` to change priority rather than re-binding.

> ⚠️ A layer must be compatible with the function's runtime. `--runtime` is a comma-separated list;
> a layer built for a runtime the function does not use will not mount.

You can also declare layers in `cloudbaserc.json` (`layers` array) and let `tcb function deploy` bind them.

### Function environment variables (`tcb function env`)

```bash
# --output-file is required. Choose a private, untracked path (it will be overwritten).
tcb function env pull my-function --output-file .env.local -e "$ENV_ID"
```

This is the read side. To **write** env vars, edit `envVariables` in `cloudbaserc.json` and push with
`tcb config update fn <name>` — see *Secrets Injection* below for the merge caveat.

---

## Secrets Injection

Inject secrets via environment variables — never hardcode credentials.

```jsonc
// cloudbaserc.json
{
  "functions": [{
    "name": "my-function",
    "envVariables": {
      "DB_HOST": "10.0.0.1",
      "API_KEY": "{{env.API_KEY}}"  // resolved from the deployment environment
    }
  }]
}
```

```bash
# Update env vars without redeploying code
tcb config update fn my-function -e "$ENV_ID"
# Verify in the same environment; keep the output private.
tcb function detail my-function -e "$ENV_ID"
```

> 💡 For values you do not want in git, prefer CloudBase-managed configuration over a committed
> `cloudbaserc.json`. The CLI has no per-function secret store — `tcb secrets`
> only returns session credentials (see `cloudrun.md`).

> ⚠️ **`config update fn` with nonempty `envVariables`:** interactively choose overwrite (the default) or merge (local values win on matching keys). `--yes` or `CLOUDBASE_CI=1` selects overwrite; non-interactive mode without either selects merge. Before an overwrite, compare the target variables and include every key you intend to keep.

For CI/CD pipelines, use shell variable substitution:

```bash
export API_KEY="$CI_SECRET_API_KEY"
```

Access in code:

```javascript
const apiKey = process.env.API_KEY;
const dbUrl = process.env.DB_URL;
```

---

## cloudbaserc.json Function Config

```jsonc
{
  "envId": "your-env-id",
  "functionRoot": "cloudfunctions",  // 函数代码根目录
  "functions": [
    {
      "name": "my-event-fn",
      "handler": "index.main",        // ⚠️ format: filename.export
      "runtime": "Nodejs18.15",
      "timeout": 10,
      "memorySize": 256,
      "installDependency": true,       // 云端安装依赖 (Event only)
      "envVariables": { "NODE_ENV": "production" },
      "triggers": [],
      "ignore": ["node_modules/**", ".git/**"]
    },
    {
      "name": "my-http-fn",
      "handler": "index.main",
      "runtime": "Nodejs18.15",
      "timeout": 60,
      "memorySize": 512,
      "type": "HTTP"                   // HTTP 云函数
    }
  ]
}
```

### Key Fields

| Field | Description | Default |
|-------|-------------|---------|
| `name` | 函数名称 (required) | — |
| `handler` | 入口，格式 `filename.export` | `index.main` |
| `runtime` | Node.js runtime | SCF: `Nodejs20.19`; CBF: `Nodejs24.11` |
| `timeout` | Seconds; the valid range depends on the function type (CLI validation accepts 7200 for WebSocket) | `3` |
| `memorySize` | MB; CLI validation accepts 4096 for CBF | SCF: `256`; CBF: `1024` |
| `installDependency` | Online dependency installation; for SCF Node.js 22+ package dependencies locally | `true` in the default Node.js deploy config |
| `envVariables` | 环境变量 key-value | `{}` |
| `type` | 函数类型 (`Event` / `HTTP`) | `Event` |
| `triggers` | 触发器数组 | `[]` |
| `functionRoot` | 所有函数的代码根目录 | `functions` |
| `dir` | Function directory relative to the project root | `<functionRoot>/<name>` |
| `ignore` | 部署时排除的文件 glob | `[]` |

> ⚠️ **`handler` format (入口格式):** Must be `filename.export` — e.g., `index.main`.
> Do NOT include file extension or directory path. Wrong: `src/index.main`, `index.js.main`.

> ⚠️ **`functionRoot` vs `dir`:** `functionRoot` is the parent directory for ALL functions.
> By default the directory is `<functionRoot>/<name>`. To override it, set the full project-relative
> path, e.g. `"dir": "cloudfunctions/actual-folder-name"`.

### Supported Runtimes (运行时)

CLI 3.11.0 accepts only `Nodejs24.11` for the CBF backend. On SCF, the Node.js choices are `Nodejs16.13`, `Nodejs18.15`, `Nodejs20.19`, `Nodejs22.21` and `Nodejs24.11`; non-Node choices include `Python3.10`, `Go1`, `Java11` and `Php8.0`. Check the target backend before reusing a config across environments.

> HTTP Functions require `scf_bootstrap` file (executable, port 9000, LF line endings).

---

## Common Errors (Top-5)

### 1. `Function not exist` / 函数不存在

**Cause:** Name typo or function not yet deployed.
```bash
tcb function list                    # verify name exists
tcb function deploy my-function      # deploy if missing
```

### 2. `Module not found` / 模块未找到

**Cause:** Dependencies not installed in deployed environment.
```bash
# Event Function: enable cloud install
# cloudbaserc.json → "installDependency": true, exclude node_modules

# HTTP Function: bundle locally
npm install --production
tcb function deploy my-http-fn --httpFn
```

### 3. `Execution timeout` / 执行超时

**Cause:** Function exceeds configured `timeout`.
```bash
tcb function detail my-function      # check current timeout
# Increase in cloudbaserc.json → "timeout": 60
tcb config update fn my-function
```
Also check: infinite loops, unresolved promises, slow external API calls.

### 4. `Deploy timeout` / 部署超时

**Cause:** Large code package or slow network.
```bash
# Reduce package — add to cloudbaserc.json:
# "ignore": ["node_modules/**", "test/**", ".git/**", "*.md"]
# Or use installDependency: true to skip uploading node_modules
tcb function deploy my-function
```

### 5. `HTTP 404 / CORS` — 访问不通

**Cause:** HTTP access not configured, path mismatch, or missing CORS headers.
```bash
tcb function detail my-function      # verify HTTP access config
# Ensure HTTP Function listens on port 9000
# Ensure scf_bootstrap exists and is executable (chmod +x)
# For CORS: add Access-Control-Allow-Origin header in function code
```

---

## Self-Check

Before deploying:

- [ ] Confirmed target `envId` with the user? (`tcb env list`)
- [ ] `cloudbaserc.json` has correct `functionRoot` and function `name`?
- [ ] `handler` format is `filename.export` (no path, no `.js`)?
- [ ] `runtime` explicitly set (not relying on default)?
- [ ] HTTP Function has `scf_bootstrap` with `chmod +x`, port 9000, LF endings?
- [ ] `installDependency` consistent? (Event only; no `node_modules` in upload)
- [ ] Secrets in `envVariables`, not hardcoded?
- [ ] `ignore` excludes test files, docs, `.git`?

After deploying:

- [ ] Verified with `tcb function detail <name> -e <envId>` in the deployment target?
- [ ] Tested with `tcb function invoke <name>`?
- [ ] Checked logs with `tcb logs search --query 'function_name:"<name>"'` for startup errors?
- [ ] Triggers working? (`tcb function detail <name>` — triggers are listed there; there is no `function trigger list`)

When updating env vars:

- [ ] Queried current vars first? (`tcb function detail <name>`)
- [ ] Chose merge or reviewed the complete set before overwrite (including CI `--yes`)?
