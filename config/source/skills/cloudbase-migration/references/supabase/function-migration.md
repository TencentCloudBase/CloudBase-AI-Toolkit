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

### Conversion, Quota & Architecture Decision Sequence

```mermaid
flowchart TD
    S["Edge Function Inventory<br/>(count, entry, auth, secrets, egress)"] --> Q{"Function count exceeds env quota<br/>(50 trial / 200 paid)?"}
    Q -->|"Yes"| AGG["Consolidate by domain/security boundary into HTTP router functions,<br/>or request ticket quota bump / CloudRun / multi-env"]
    Q -->|"No"| N
    AGG --> N{"Needs fixed egress IP, persistent process,<br/>custom runtime, or unavailable VPC?"}
    N -->|"Yes"| CR["Route to CloudRun (VpcConf)"]
    N -->|"No"| T{"Needs raw HTTP / SSE /<br/>non-POST / custom status or headers?"}
    T -->|"Yes (default)"| HTTP["Type=HTTP (scf_bootstrap 0755 + port 9000)<br/>V2 cbf: direct path + live VpcConfig check | V1 scf: ?webfn=true / X-Tcb-Webfn"]
    T -->|"No (pure JSON-in/JSON-out)"| EVT["Type=Event (Handler=index.main, exports.main)"]
```

1. **Function count quota & architecture consolidation** (official limits: <https://docs.cloudbase.net/cloud-function/v2/limits>):
   - Per-environment limits are **50 functions (trial)** and **200 functions (paid plans; higher limits via support ticket)**; each V2 function supports up to **100 MB compressed / 500 MB uncompressed / 20,000 files**, **1–4 GB RAM**, **900s timeout**, and default multi-concurrency.
   - **Avoid blind 1:1 nano-function migration when count > quota**: Supabase Edge Functions are small single-route isolates (256 MB RAM / 2s CPU / 5–20 MB bundle), whereas a CloudBase V2 HTTP function behaves like a lightweight Serverless microservice.
   - **Preferred strategy — Domain-level HTTP Router Functions**: Group stateless endpoints sharing the same domain and security/credential boundary into one `Type=HTTP` router function (native `http` / Express / Hono) behind gateway routes (`CreateHTTPServiceRoute`). This bypasses the 200-function limit while reducing cold starts and packaging duplication.
   - **Split boundaries (do NOT merge across these)**:
     1. *Distinct security / credential boundaries*: isolate `service_role` / privileged admin handlers from public / `anon` endpoints (also prevents exceeding the 8 KB per-function env var ceiling).
     2. *Divergent resource / timeout profiles*: separate heavy/long-running/SSE (2C4G, long timeout) from high-QPS light JSON handlers (0.5C1G).
     3. *Critical failure / release domains*: isolate core auth/payment handlers from frequently changing experimental endpoints.
   - **Alternative strategies**: Submit a quota-increase ticket when strict 1:1 isolation is required within reasonable scale; or move to [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md) (no 200-function or 8 KB env ceiling) / split across environments by business domain when scale or runtime requirements exceed V2 limits.
   - **Post-migration architecture**: Apply BaaS-first (`app.rdb()` + RLS + PG RPC for standard CRUD -> zero functions), keeping environments to ~5–30 domain-level HTTP functions rather than hundreds of single-route functions.
2. **Scope unit**: Treat each Edge Function as a complete directory closure (entry file, `_shared/` imports, `deno.json(c)`, `config.toml` function config, secret refs, static files), not a standalone `.ts`. See the unified V1/V2 backend matrix in [index.md](./index.md).
3. **Choose function type**:
   - **HTTP Function (`Type=HTTP`, default)**: Supabase Edge Functions are natively HTTP (`Request -> Response`). Use `scf_bootstrap` (`0755`, `#!/bin/bash` + `exec node index.js`) + HTTP server listening on `9000` to preserve Request/Response, status codes, non-POST, custom headers, SSE streaming, and multipart.
   - **Event Function (`Type=Event`, downgrade only)**: `exports.main = async (event, context)` (`Handler: "index.main"`). Use only when an endpoint can be simplified to pure JSON-in/JSON-out without raw HTTP semantics, custom status codes, or streaming.
   - **VPC & CloudRun boundary**: Check live V2 `VpcConfig` availability in the target environment (`tcb/UpdateFunctionConfiguration` `VpcConfig` / <https://docs.cloudbase.net/cloud-function/v2/limits>). Use V2 `VpcConfig` when enabled for the target env; otherwise — or whenever **fixed egress IP**, persistent processes, WebSocket long connections, or non-Node.js runtimes are required — route to [`../../../cloudrun-development/SKILL.md`](../../../cloudrun-development/SKILL.md).
4. **Detect self-hosted internal gateway URLs & in-function `supabase-js` calls**:
   - During read-only inventory, flag hardcoded or default internal gateway URLs (e.g. non-TLS self-hosted container aliases on port `8000`) and in-function `@supabase/supabase-js` `createClient(...)` usage.
   - Reference target paths (choose one; do NOT build an open-URL forwarding proxy):
     1. **CloudBase gateway REST / compatible endpoint**: replace the internal gateway base URL with `https://${process.env.TCB_ENV}.api.tcloudbasegateway.com` (point `@supabase/supabase-js` to `/supabase`, or call `/v1/rdb/rest/<table>`, `/auth/v1/*`, `/v1/functions/<fn>` directly; note `supabase.functions` is unsupported on `/supabase` and must call `/v1/functions/<fn>`).
     2. **CloudBase Node SDK internal path**: for same-env DB/storage access, switch to `@cloudbase/node-sdk` 4.x (`tcb.init({ env: tcb.SYMBOL_CURRENT_ENV })` + `CLOUDBASE_APIKEY`), which uses internal networking without public egress traffic.
5. **编译 + shim + 按需适配器**：用随 skill 分发的 `cloudbase-migrate.mjs`（内嵌 WASM，免安装依赖）编译 TS、`npm:`/`jsr:`/URL 导入。支持 `Deno.serve` 与默认导出，保留受限 Deno shim 和 `withSupabase` auth 映射；无法适配的 API 记 `container`/`manual`，不假装 Node 是完整 Deno。参数与鉴权映射见 [modules](./modules.md)。默认 `modules.functions.type: http`；纯 JSON 场景显式 `event`。因为 Node.js 22+ 不支持云端装依赖，统一部署 `InstallDependency=FALSE`。
6. **访问入口**：默认使用 HTTP API `https://<envId>.api.tcloudbasegateway.com/v1/functions/<name>`（V1 后端附 `?webfn=true`），工具不创建 HTTP 网关路由；`entry: gateway-route | both` 才创建 `/functions/v1/<name>` 路由。迁移工具不处理存量网关路由。函数内客户端指向 `/supabase`，不做运行态路径改写。前端 `supabase.functions.invoke` 不可用（`/supabase` 不支持 `supabase.functions`），改为薄封装 `invokeFn(name, body, token)` 调用 `/v1/functions/<name>` 并带 `Authorization: Bearer <JWT 或 Publishable Key>`。Stage 0 验证兼容端点后才部署。
7. **OPA 策略**：环境级 `authz.user.rego`，按 `input.cloudbase.resource_type == "functions"` 统一匹配，等价 Supabase `verify_jwt`：全部 `verify_jwt=true` 时 `not input.subject.auth_type == "unauthenticated"`；全部 `false` 时直接 `allow`；混用不自动写入。默认 `opa: prompt` 只生成 `out/functions/opa-policy.rego`，`auto` 才写 `ModifyEnvConfig`（合并、2 KiB / 20 条规则上限），`verify` 检查放行。

## Recommended source-level migration: `@supabase/server` -> `@cloudbase/server`

Use when the user wants to rewrite `withSupabase` functions as native CloudBase code (instead of relying on the compile shim in step 5). Both packages share the `withXxx(config, handler)` shape, the `auth` mode names, and a client pair, but differ in runtime, identity model and data layer. Pick a path per function (paths can be mixed in one project):

| Handler characteristics | Path | Target |
| --- | --- | --- |
| Only needs a few inputs (JSON body, query params) and returns JSON | **A. Event function** | `withCloudbase` + `Type=Event` |
| Needs `Request` semantics: headers / URL / method, `formData()`, streaming body, custom `Response` (redirect, SSE, binary, Set-Cookie), raw body for webhook signature verification | **B. Keep Fetch style** | `withCloudbaseFetch` + `Type=HTTP` |

Rule of thumb: if input/output fits `{ event }`, choose A (simpler entry, no adapter, shorter cold start/call chain); if any spot needs the raw `Request` or control over headers/status/stream, choose B.

### Common changes

| `@supabase/server` | `@cloudbase/server` | Notes |
| --- | --- | --- |
| `withSupabase(config, handler)` | A: `withCloudbase(config?, handler)`; B: `withCloudbaseFetch(config, handler)` | |
| `ctx.supabase` / `ctx.supabaseAdmin` | `ctx.cloudbase` / `ctx.cloudbaseAdmin` | Caller client (user identity in `user` mode) / admin client with server credentials |
| `ctx.userClaims` (`id`, `email`, `role`) | `ctx.user` (`uid`, `authMethod`, `accessToken`) | No `email` / `role` / `appMetadata` / `userMetadata`; query user profile via SDK when needed |
| `ctx.jwtClaims` | none | JWT is not parsed; rewrite logic that depends on `exp` / `sub` |
| `secret:<name>`, `secret:*` | unsupported | Single `CLOUDBASE_APIKEY` only |
| `verify_jwt = false` | no equivalent | No config needed |

Auth semantics differ (easy to miss):

| Mode | Supabase | CloudBase |
| --- | --- | --- |
| `user` | JWKS signature verification; reject on failure | **No signature verification**; only requires a non-empty access token; session validity is decided by later SDK calls |
| `secret` | `apikey` header compared with `SUPABASE_SECRET_KEYS` | **No comparison**; the presented key is used as the admin key, falling back to `CLOUDBASE_APIKEY` |
| `publishable` | `apikey` compared with publishable key | **Always matches** |
| `none` | no check | always matches |

Because `user` mode does not verify tokens, enforce authorization at the data layer (RLS / permission rules) and via OPA (see step 7); never rely on `withCloudbase*` alone as the access gate.

Identity: `ctx.user.uid` is only set when the token comes from the platform context (`extendedContext`, `x-cloudbase-context`, `event.tcbContext`); with a bare `Authorization: Bearer` only `accessToken` is present.

Data layer: `@cloudbase/server` depends on `@cloudbase/js-sdk` V4 directly, so `ctx.cloudbase` / `ctx.cloudbaseAdmin` are ready-made SDK clients; do NOT install `@cloudbase/js-sdk` again in the function project. `ctx.supabase.from("t").select()` (PostgREST style) must be rewritten per call site to the CloudBase SDK (e.g. `ctx.cloudbase.database().collection("t").get()`), and tables / RLS do not migrate by themselves — complete [data-migration.md](./data-migration.md) and [auth-migration.md](./auth-migration.md) first, then use `ctx.cloudbase` (user permission) vs `ctx.cloudbaseAdmin` (admin permission) accordingly.

Environment variables:

| Supabase | CloudBase |
| --- | --- |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | Env ID `TCB_ENV` (or `SCF_NAMESPACE`); region `TENCENTCLOUD_REGION` (default `ap-shanghai`) |
| `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_KEYS` | `CLOUDBASE_APIKEY` (server-side API key as admin key) or platform-injected `TENCENTCLOUD_SECRET*` |
| `Deno.env.get(...)` | `process.env` |

On Cloud Functions V2 (`Backend=cbf`), `CLOUDBASE_APIKEY` must be injected into the function environment: `ctx.cloudbaseAdmin` uses it as the admin credential, so a missing key makes admin-side calls fail. Inject it via step 3 of the API sequence above (merge with existing variables first) and keep it in environment variables only, never in code.

CORS: `withCloudbaseFetch` adds CORS headers and answers `OPTIONS` (on by default, `cors: false` to disable); `withCloudbase` (event) has **no** CORS and accepts no `cors` option — cross-origin is handled by the gateway / access service.

### Path A: event function (`withCloudbase`)

1. List what the handler actually reads from `Request` and move it into an `event` shape.
2. `return Response.json(x)` -> `return x`; express errors via a `code` in the return value or by throwing (no HTTP status).
3. Replace `ctx.supabase` / `ctx.supabaseAdmin` / `ctx.userClaims`.
4. Export `main` instead of `export default { fetch }`; deploy with `Type=Event`, `Handler=index.main`.

```ts
import { withCloudbase } from "@cloudbase/server";

interface PlaceOrderEvent { skuId: string; quantity: number }

export const main = withCloudbase<PlaceOrderEvent>(
  { auth: "user" },
  async (event, ctx) => {
    const uid = ctx.user?.uid;
    if (!uid) return { ok: false, code: "MISSING_USER" };

    const sku = await ctx.cloudbaseAdmin.database().collection("inventory")
      .where({ skuId: event.skuId }).limit(1).get();
    const stock = sku.data[0];
    if (!stock || stock.remain < event.quantity) return { ok: false, code: "OUT_OF_STOCK" };

    const order = await ctx.cloudbase.database().collection("orders")
      .add({ uid, skuId: event.skuId, quantity: event.quantity });
    return { ok: true, orderId: order.id };
  },
);
```

- On auth failure `withCloudbase` **throws** `AuthError` (with `code`, `status`) rather than returning a `Response`; callers handle it as an exception.
- `config` is optional: `withCloudbase(handler)` equals `withCloudbase({}, handler)` with `auth` defaulting to `"user"`.
- The token is read automatically from `context.extendedContext` (Cloud Functions V2) or `event.tcbContext` (V1 / SCF); callers need not pass `Authorization`.
- Callers: `supabase.functions.invoke(name, { body })` -> SDK `callFunction` with `body` as `data` (= `event`); check `ok` / `code` or catch exceptions instead of HTTP status codes.
- Fall back to Path B when the handler needs raw headers (webhook signatures), raw body, streaming / redirect / `Set-Cookie` / binary responses, or when clients are fixed to an HTTP URL and status-code contract.

### Path B: `withCloudbaseFetch` + HTTP function

1. Swap `withSupabase` for `withCloudbaseFetch` and the import for `@cloudbase/server`; replace `ctx` fields as above.
2. Export the handler and mount it with a Node adapter (below); deploy as `Type=HTTP` with `scf_bootstrap` and port `9000`.

```ts
// app.ts
import { withCloudbaseFetch } from "@cloudbase/server";

export const handler = withCloudbaseFetch({ auth: "user" }, async (req, ctx) => {
  const { skuId, quantity } = await req.json();
  const uid = ctx.user?.uid;
  if (!uid) return Response.json({ message: "missing user" }, { status: 401 });
  // ... same data-layer rewrite as Path A; Response and status codes stay unchanged
  return Response.json({ ok: true });
});
```

Bare Node HTTP functions receive `IncomingMessage` / `ServerResponse`, so an adapter is required (a dependency of the business project, not of `@cloudbase/server`):

```ts
import { serve } from "@hono/node-server"; // or: import { serve } from "srvx";
import { handler } from "./app.js";

serve({ fetch: handler, port: Number(process.env.PORT ?? 9000) });
```

- Listen on the platform port (default `9000`; CloudRun per service config). The adapter preserves the platform-injected `x-cloudbase-context`, from which `user` mode takes the access token.
- If a gateway already handles CORS, pass `cors: false`.
- For multiple routes in one HTTP function, dispatch outside the adapter and wrap each route with `withCloudbaseFetch`, choosing `auth` per route.
- Callers: replace `supabase.functions.invoke` / `/functions/v1/<name>` with the HTTP API URL (see step 6); the `apikey` header is still read as the client key but is not compared.

### Checklist and validation

- [ ] Path A or B chosen per function; dependency swapped to `@cloudbase/server` and `npm:` / `jsr:` imports replaced with normal npm deps (deploy with `InstallDependency=FALSE`, so bundle them).
- [ ] Wrappers, `ctx` fields and `userClaims` -> `user` fully replaced; data-layer queries rewritten and data / permissions ready on CloudBase.
- [ ] `TCB_ENV`, `TENCENTCLOUD_REGION`, `CLOUDBASE_APIKEY` (required on Cloud Functions V2) available (never write the key into code or repo).
- [ ] Path A: no logic depends on CORS, HTTP status codes or raw body. Path B: adapter, port and CORS strategy confirmed.
- [ ] Callers (frontend, timers, other functions) switched to CloudBase invocation.
- [ ] Unit tests: `env` can be injected via `config.env` to test auth and handler branches without a real environment; integration: verify `user` mode with and without an access token.

## Pitfalls

- **Audit entrypoints & wrappers before designing adapters**: New official templates use `export default { fetch }` (optionally with `@supabase/server` `withSupabase`), while legacy converters only handle `Deno.serve`. Audit real entrypoint patterns and auth modes first.
- **HTTP API token validation precedes OPA**: `https://<envId>.api.tcloudbasegateway.com/v1/functions/<fn>` requires a single **`Authorization: Bearer <Publishable Key | access_token | API Key>`** header; OPA then decides per `authz.user.rego`. Public endpoints (`verify_jwt=false` / `auth:'none'`) need the `resource_type == "functions"` allow rule (or per-path rule); HTTP API always requires some credential, so `unauthenticated` does not occur there.
- **OPA is environment-wide**: `authz.user.rego` is a single environment-level policy (2 KiB and 20 non-default rules, Rego v1, package `authz.user`), so writing it in the console replaces the whole policy and immediately disables legacy gateway entries. The tool's `opa: auto` path **merges** its rules into the existing policy and stops with a gap on conflicts or limits; it never blind-overwrites.
- **Secret injection via request headers**: If source secrets are injected via custom request headers, map them explicitly to target credentials/env vars and verify gateway header forwarding/filtering.
- **`UpdateFunctionConfiguration` is full-overwrite**: `Environment.Variables` replaces the entire list. MUST call `tcb/GetFunction` first, merge existing custom variables, then submit.
- **Reserved prefix exemptions**: `TCB_` and `AGS_` are reserved (`TCB_ENV` is auto-injected on V2 HTTP/Event, absent on V1 `Backend=scf`). `CLOUDBASE_` is also reserved EXCEPT `CLOUDBASE_APIKEY` and `CLOUDBASE_API_KEY` are exempted; unexempted reserved keys fail with `InvalidParameterValue.EnvironmentSystemProtect`.
- **Environment variable size ceiling**: Public product docs specify **≤ 8 KB** total (names + values, including `CLOUDBASE_APIKEY`), while API error `InvalidParameterValue.EnvironmentExceededLimit` notes CBF default **32 KiB** and **≤ 100** Secret references. **Automated validation MUST enforce the conservative 8 KB product-doc ceiling.**
- **Key rotation has zero grace window for static env vars**: Deleting an API Key breaks functions immediately. Rotate in strict order: `tcb/CreateApiKey` -> `tcb/GetFunction` merge -> `tcb/UpdateFunctionConfiguration` -> wait for `Status=Active` & verify new instance -> delete old Key.
- **V2 platform limits**: Per-env function quota is **50 (trial) / 200 (paid; ticket for higher)**; package ≤ **100 MB compressed / 500 MB uncompressed / 20,000 files**; no timer triggers, no layers, no provisioned concurrency, no fixed egress IP; verify live V2 `VpcConfig` support on the target env before falling back to CloudRun for VPC; multi-concurrency per instance is enabled by default (keep request state inside handler, never module globals).
- **`supabase-js` CORS header gap**: `@supabase/supabase-js` auth calls send `X-Supabase-Api-Version` automatically; verify gateway `OPTIONS` `Access-Control-Allow-Headers` includes it (otherwise browsers fail CORS even on `204` preflight).
- **Sensitive runtime data**: MUST NOT write API Keys into `cloudbaserc.json` or repo, MUST NOT call `getFunctionDetail(revealEnvValues=true)`, and MUST NOT echo `req.headers` / `x-cloudbase-context` / `process.env`.

## Verification

1. **Artifact lint**: 无未解析的 `jsr:` / `npm:` / `.ts` 导入，允许已内嵌实现的 Deno shim； `scf_bootstrap` has `0755` permissions; HTTP handler listens on `9000`.
2. **Control-plane readback (`tcb/GetFunction` & `tcb/ListFunctions`)**: Confirm `Status=Active`, `Namespace=<envId>`, `Runtime=Nodejs24.11`, and `CLOUDBASE_APIKEY` present with non-zero length (equivalent MCP `getFunctionDetail(revealEnvValues=false)`).
3. **HTTP API invocation (JSON & SSE)**: Call `/v1/functions/<fn>` (V1 `Backend=scf`: append `?webfn=true`; V2 `Backend=cbf`: direct). Missing credential returns `401 MISSING_CREDENTIALS`; credential present but not allowed returns `403 EXCEED_AUTHORITY` (check OPA). Single-header `Authorization: Bearer` with expected payload returns `200`. For SSE streaming functions, verify `Content-Type: text/event-stream` and incremental chunk-by-chunk delivery via `curl -N` (confirm no full-response buffering).
4. **Data-plane key check (optional probe)**: Confirm `hasCloudbaseApiKey: true`, length, and `sha256` digest match expected key without logging or returning plaintext.
5. Close out via [`../_shared/acceptance.md`](../_shared/acceptance.md).
