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
5. **访问入口**：工具创建默认 HTTP 域名下 `/functions/v1/<name>` 路由，与平台 `/v1/functions/<name>` 是不同入口；函数内客户端指向 `/supabase`，不做运行态路径改写。Stage 0 验证兼容端点后才部署。

## Pitfalls

- **Audit entrypoints & wrappers before designing adapters**: New official templates use `export default { fetch }` (optionally with `@supabase/server` `withSupabase`), while legacy converters only handle `Deno.serve`. Audit real entrypoint patterns and auth modes first.
- **Gateway unified token validation precedes routing**: `https://<envId>.api.tcloudbasegateway.com/v1/functions/<fn>` validates a single **`Authorization: Bearer <Publishable Key | access_token | API Key>`** header before routing. Public endpoints (`verify_jwt=false` / `auth:'none'`) cannot be opened in function code alone — configure an explicit gateway route (`tcb/CreateHTTPServiceRoute` or equivalent `manageGateway`) and, when needed, verify JWTs in code.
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
3. **Gateway invocation (JSON & SSE)**: Confirm unauthenticated request returns gateway `401 MISSING_CREDENTIALS`, and single-header `Authorization: Bearer` returns `200` with expected payload (on V1 `Backend=scf` HTTP functions invoked via external HTTP API, append `?webfn=true` where required; V2 `Backend=cbf` hits HTTP functions directly). For SSE streaming functions, verify `Content-Type: text/event-stream` and incremental chunk-by-chunk delivery via `curl -N` (confirm no full-response buffering).
4. **Data-plane key check (optional probe)**: Confirm `hasCloudbaseApiKey: true`, length, and `sha256` digest match expected key without logging or returning plaintext.
5. Close out via [`../_shared/acceptance.md`](../_shared/acceptance.md).
