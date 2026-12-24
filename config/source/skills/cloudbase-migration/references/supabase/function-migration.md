# Supabase Edge Functions -> CloudBase Functions (V2)

## When to use

Use when migrating Supabase Edge Functions (`export default { fetch }`, `Deno.serve`, `deno.json(c)`, `jsr:`/`npm:` specifiers, `withSupabase`, `verify_jwt`) to CloudBase Functions, managing function code/config/`CLOUDBASE_APIKEY` via Cloud API, or diagnosing `/v1/functions/<fn>` auth/CORS failures.

Does NOT cover scheduled triggers ([scheduled-tasks.md](./scheduled-tasks.md)) or generic greenfield function creation ([`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md)).

## Prerequisites

- Complete [`../_shared/prerequisites.md`](../_shared/prerequisites.md) — MUST finish a **read-only inventory** of entrypoints, auth modes, `verify_jwt`, secret references, and egress targets before selecting a wrapper or migration strategy.
- Check environment function backend via `tcb/DescribeEnvInfo` (`2018-06-08`): `EnvBaseInfo.Functions[].Backend` (`cbf` = V2, `Nodejs24.11` only, no Deno runtime; `scf` = V1).
- Read [`../../../cloud-functions/SKILL.md`](../../../cloud-functions/SKILL.md) and [`../../../cloud-functions/references/http-function-credentials.md`](../../../cloud-functions/references/http-function-credentials.md).

## API & Execution Sequence

### Cloud API First-Class Actions (`tcb` / `2018-06-08`)

Equivalent HTTP API 3.0: `POST /`, `Host: tcb.tencentcloudapi.com`, `X-TC-Action`, `X-TC-Version: 2018-06-08`, TC3-HMAC-SHA256 signing. Every write MUST pass explicit `EnvId` and read back `Namespace` = `<envId>`. Equivalent channels: MCP `manageFunctions`/`queryFunctions` (with per-call `envId`, fixed in MCP `2.39.2+`; verify `Namespace` on older installs) or CLI `tcb fn deploy --httpFn --dir <dir> --runtime Nodejs24.11 --install-dependency false --json`.

| Step | service / Action / Version | Minimal Request Payload (Placeholders) | Success / Failure Criteria | Read-Only Readback |
| --- | --- | --- | --- | --- |
| 0. Check backend & existing functions | `tcb` / `DescribeEnvInfo` & `ListFunctions` / `2018-06-08` | `{"EnvId":"<envId>"}` | Success: confirms `Backend` (`cbf`/`scf`) and existing function inventory in `Namespace=<envId>`. Fail: wrong `Namespace` means env mismatch. | `tcb` / `ListFunctions` / `2018-06-08` |
| 1. Create function | `tcb` / `CreateFunction` / `2018-06-08` | HTTP (default): `{"EnvId":"<envId>","FunctionName":"<fn>","Handler":"scf_bootstrap","Runtime":"Nodejs24.11","MemorySize":1024,"Timeout":10,"Type":"HTTP","InstallDependency":"FALSE","Code":{"ZipFile":"<base64-zip>"}}` (for `Type:"Event"` JSON-only downgrade, set `"Handler":"index.main","Type":"Event"`) | Success: `Status=Active`, `Namespace=<envId>`, `Runtime=Nodejs24.11`, `Type` matches. Fail: `CreateFailed` (inspect `StatusReasons`) or `InvalidParameterValue.EnvironmentSystemProtect`. | `tcb` / `GetFunction` / `2018-06-08` `{"EnvId":"<envId>","FunctionName":"<fn>"}` + `ListFunctions` (`Namespace` check). |
| 2. Update function code | `tcb` / `UpdateFunctionCode` / `2018-06-08` | `{"EnvId":"<envId>","FunctionName":"<fn>","Handler":"scf_bootstrap","InstallDependency":"FALSE","Code":{"ZipFile":"<base64-zip>"}}` | Success: `Status=Active` after async deploy settles. Fail: `UpdateFailed` or missing `0755` permission on `scf_bootstrap`. | `tcb` / `GetFunction` / `2018-06-08` |
| 3. Configure env vars / `CLOUDBASE_APIKEY` | `tcb` / `UpdateFunctionConfiguration` / `2018-06-08` | `{"EnvId":"<envId>","FunctionName":"<fn>","Environment":{"Variables":[{"Key":"CLOUDBASE_APIKEY","Value":"<plaintext-api-key>"}]}}` | Success: `Status=Active` and merged variables persisted; triggers automatic pool swap (no code redeploy needed). Fail: `InvalidParameterValue.EnvironmentExceededLimit` or `EnvironmentSystemProtect`. | `tcb` / `GetFunction` / `2018-06-08` (returns `Environment`; `ListFunctions` omits it; `DescribeFunction` is `InvalidAction`). |

### Conversion & Packaging Sequence

```mermaid
flowchart TD
    S["Edge Function Inventory<br/>(entry, auth, secrets, egress)"] --> N{"Needs VPC, fixed egress IP,<br/>persistent process, or custom runtime?"}
    N -->|"Yes"| CR["Route to CloudRun (VpcConf)"]
    N -->|"No"| T{"Needs raw HTTP / SSE /<br/>non-POST / custom status or headers?"}
    T -->|"Yes (default)"| HTTP["Type=HTTP (scf_bootstrap 0755 + port 9000)<br/>V2 cbf: direct path | V1 scf: ?webfn=true / X-Tcb-Webfn"]
    T -->|"No (pure JSON-in/JSON-out)"| EVT["Type=Event (Handler=index.main, exports.main)"]
```

1. **Scope unit**: Treat each Edge Function as a complete directory closure (entry file, `_shared/` imports, `deno.json(c)`, `config.toml` function config, secret refs, static files), not a standalone `.ts`. See the unified V1/V2 backend matrix in [index.md](./index.md).
2. **Choose function type**:
   - **HTTP Function (`Type=HTTP`, default)**: Supabase Edge Functions are natively HTTP (`Request -> Response`). Use `scf_bootstrap` (`0755`, `#!/bin/bash` + `exec node index.js`) + HTTP server listening on `9000` to preserve Request/Response, status codes, non-POST, custom headers, SSE streaming, and multipart.
   - **Event Function (`Type=Event`, downgrade only)**: `exports.main = async (event, context)` (`Handler: "index.main"`). Use only when an endpoint can be simplified to pure JSON-in/JSON-out without raw HTTP semantics, custom status codes, or streaming.
   - Need VPC, fixed egress IP, persistent process, or custom runtime -> route to [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md).
3. **Detect self-hosted internal gateway URLs & in-function `supabase-js` calls**:
   - During read-only inventory, flag hardcoded or default internal gateway URLs (e.g. non-TLS self-hosted container aliases on port `8000`) and in-function `@supabase/supabase-js` `createClient(...)` usage.
   - Reference target paths (choose one; do NOT build an open-URL forwarding proxy):
     1. **CloudBase gateway REST / compatible endpoint**: replace the internal gateway base URL with `https://${process.env.TCB_ENV}.api.tcloudbasegateway.com` (point `@supabase/supabase-js` to `/supabase`, or call `/v1/rdb/rest/<table>`, `/auth/v1/*`, `/v1/functions/<fn>` directly; note `supabase.functions` is unsupported on `/supabase` and must call `/v1/functions/<fn>`).
     2. **CloudBase Node SDK internal path**: for same-env DB/storage access, switch to `@cloudbase/node-sdk` 4.x (`tcb.init({ env: tcb.SYMBOL_CURRENT_ENV })` + `CLOUDBASE_APIKEY`), which uses internal networking without public egress traffic.
4. **编译 + shim + 按需适配器**：用随 skill 分发的 `cloudbase-migrate.mjs`（内嵌 WASM，免安装依赖）编译 TS、npm:/jsr:/URL 导入。支持 Deno.serve 与默认导出，保留受限 Deno shim 和 withSupabase auth 映射；无法适配的 API 记 container/manual，不假装 Node 是完整 Deno。参数与鉴权映射见 [modules](modules.md)。默认 `modules.functions.type: http`；纯 JSON 场景显式 `event`。部署 `InstallDependency=FALSE`。
5. **访问入口**：默认使用 HTTP API `https://<envId>.api.tcloudbasegateway.com/v1/functions/<name>`（V1 后端附 `?webfn=true`），工具不创建 HTTP 网关路由；`entry: gateway-route | both` 才创建 `/functions/v1/<name>` 路由。迁移工具不处理存量网关路由。函数内客户端指向 `/supabase`，不做运行态路径改写。前端 `supabase.functions.invoke` 不可用（`/supabase` 不支持 `supabase.functions`），改为薄封装 `invokeFn(name, body, token)` 调用 `/v1/functions/<name>` 并带 `Authorization: Bearer <JWT 或 Publishable Key>`。Stage 0 验证兼容端点后才部署。
6. **OPA 策略**：环境级 `authz.user.rego`，按 `input.cloudbase.resource_type == "functions"` 统一匹配，等价 Supabase `verify_jwt`：全部 `verify_jwt=true` 时 `not input.subject.auth_type == "unauthenticated"`；全部 `false` 时直接 `allow`；混用不自动写入。默认 `opa: prompt` 只生成 `out/functions/opa-policy.rego`，`auto` 才写 `ModifyEnvConfig`（合并、2 KiB / 20 条规则上限），`verify` 检查放行。

## Pitfalls

- **Audit entrypoints & wrappers before designing adapters**: New official templates use `export default { fetch }` (optionally with `@supabase/server` `withSupabase`), while legacy converters only handle `Deno.serve`. Audit real entrypoint patterns and auth modes first.
- **HTTP API token validation precedes OPA**: `https://<envId>.api.tcloudbasegateway.com/v1/functions/<fn>` requires a single **`Authorization: Bearer <Publishable Key | access_token | API Key>`** header; OPA then decides per `authz.user.rego`. Public endpoints (`verify_jwt=false` / `auth:'none'`) need the `resource_type == "functions"` allow rule (or per-path rule); HTTP API always requires some credential, so `unauthenticated` does not occur there.
- **OPA is environment-wide**: writing `authz.user.rego` replaces the whole user policy and immediately disables legacy gateway entries; limits are 2 KiB and 20 non-default rules, Rego v1, package `authz.user`. Never blind-overwrite an existing policy.
- **Secret injection via request headers**: If source secrets are injected via custom request headers, map them explicitly to target credentials/env vars and verify gateway header forwarding/filtering.
- **`UpdateFunctionConfiguration` is full-overwrite**: `Environment.Variables` replaces the entire list. MUST call `tcb/GetFunction` first, merge existing custom variables, then submit.
- **Reserved prefix exemptions**: `TCB_` and `AGS_` are reserved (`TCB_ENV` is auto-injected on V2 HTTP/Event, absent on V1 `Backend=scf`). `CLOUDBASE_` is also reserved EXCEPT `CLOUDBASE_APIKEY` and `CLOUDBASE_API_KEY` are exempted; unexempted reserved keys fail with `InvalidParameterValue.EnvironmentSystemProtect`.
- **Environment variable size ceiling**: Public product docs specify **≤ 8 KB** total (names + values, including `CLOUDBASE_APIKEY`), while API error `InvalidParameterValue.EnvironmentExceededLimit` notes CBF default **32 KiB** and **≤ 100** Secret references. **Automated validation MUST enforce the conservative 8 KB product-doc ceiling.**
- **Key rotation has zero grace window for static env vars**: Deleting an API Key breaks functions immediately. Rotate in strict order: `tcb/CreateApiKey` -> `tcb/GetFunction` merge -> `tcb/UpdateFunctionConfiguration` -> wait for `Status=Active` & verify new instance -> delete old Key.
- **V2 platform limits**: No timer triggers, no layers, no provisioned concurrency, no VPC, no fixed egress IP; multi-concurrency per instance is enabled by default (keep request state inside handler, never module globals).
- **`supabase-js` CORS header gap**: `@supabase/supabase-js` auth calls send `X-Supabase-Api-Version` automatically; verify gateway `OPTIONS` `Access-Control-Allow-Headers` includes it (otherwise browsers fail CORS even on `204` preflight).
- **Sensitive runtime data**: MUST NOT write API Keys into `cloudbaserc.json` or repo, MUST NOT call `getFunctionDetail(revealEnvValues=true)`, and MUST NOT echo `req.headers` / `x-cloudbase-context` / `process.env`.

## Verification

1. **Artifact lint**: 无未解析的 `jsr:` / `npm:` / `.ts` 导入，允许已内嵌实现的 Deno shim； `scf_bootstrap` has `0755` permissions; HTTP handler listens on `9000`.
2. **Control-plane readback (`tcb/GetFunction` & `tcb/ListFunctions`)**: Confirm `Status=Active`, `Namespace=<envId>`, `Runtime=Nodejs24.11`, and `CLOUDBASE_APIKEY` present with non-zero length (equivalent MCP `getFunctionDetail(revealEnvValues=false)`).
3. **HTTP API invocation (JSON & SSE)**: Call `/v1/functions/<fn>` (V1 `Backend=scf`: append `?webfn=true`; V2 `Backend=cbf`: direct). Missing credential returns `401 MISSING_CREDENTIALS`; credential present but not allowed returns `403 EXCEED_AUTHORITY` (check OPA). Single-header `Authorization: Bearer` with expected payload returns `200`. For SSE streaming functions, verify `Content-Type: text/event-stream` and incremental chunk-by-chunk delivery via `curl -N` (confirm no full-response buffering).
4. **Data-plane key check (optional probe)**: Confirm `hasCloudbaseApiKey: true`, length, and `sha256` digest match expected key without logging or returning plaintext.
5. Close out via [`../_shared/acceptance.md`](../_shared/acceptance.md).
