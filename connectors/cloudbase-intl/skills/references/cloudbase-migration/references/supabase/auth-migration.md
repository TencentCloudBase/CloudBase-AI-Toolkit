# Supabase Auth, Signing Keys, Custom Login & Third-Party IdPs

## When to use

Use when migrating Supabase JWT signing keys / publishable & secret API keys, bridging custom auth via CloudBase Custom Login Tickets (`tcb/CreateCustomLoginKey`, `/auth/v1/signin/custom`), or reconfiguring third-party OAuth/SSO providers and `linkIdentity`.

Does NOT cover basic `auth.users` email/password import ([data-migration.md](./data-migration.md)) or generic Web login UI ([`../../../auth-web-cloudbase/SKILL.md`](../../../auth-web-cloudbase/SKILL.md)).

## Prerequisites

- Complete [`../_shared/prerequisites.md`](../_shared/prerequisites.md) and confirm target Auth version via `tcb/DescribeEnvInfo` (`2018-06-08`).
- Read [`../../../auth-tool-cloudbase/SKILL.md`](../../../auth-tool-cloudbase/SKILL.md) (keep management `auth` separate from app-side `queryAppAuth` / `manageAppAuth`).
- For Node.js Ticket issuance, read [`../../../auth-nodejs-cloudbase/SKILL.md`](../../../auth-nodejs-cloudbase/SKILL.md); for language-agnostic HTTP auth exchange, read [`../../../http-api-cloudbase/SKILL.md`](../../../http-api-cloudbase/SKILL.md).

## API & Execution Sequence

### Cloud API First-Class Actions (`tcb` / `2018-06-08`)

Equivalent HTTP API 3.0: `POST /`, `Host: tcb.intl.tencentcloudapi.com`, `X-TC-Action`, `X-TC-Version: 2018-06-08`, TC3-HMAC-SHA256 signing.

| Step | service / Action / Version | Minimal Request Payload (Placeholders) | Success / Failure Criteria | Read-Only Readback |
| --- | --- | --- | --- | --- |
| 0. Check env & auth config | `tcb` / `DescribeEnvInfo` / `2018-06-08` (and `DescribeLoginConfig` / `DescribeAuthConfig` per API index) | `{"EnvId":"<envId>"}` | Success: confirms Auth version & enabled login methods. | `tcb` / `DescribeEnvInfo` / `2018-06-08` (equivalent MCP `queryAppAuth(action="getLoginConfig")`). |
| 1. Generate Custom Login Key | `tcb` / `CreateCustomLoginKey` / `2018-06-08` (<https://cloud.tencent.com/document/api/876/130046>) | `{"EnvId":"<envId>"}` | Success: returns `KeyID` (UUID) and one-time RSA 1024-bit PKCS#1 `PrivateKey` (never returned again; prior non-expiring keys auto-expire in 2 hours). Fail: `InvalidParameter` / `ResourceUnavailable`. | Target JWKS `GET https://<envId>.api.intl.tcloudbasegateway.com/auth/v1/.well-known/jwks.json` + controlled Ticket exchange smoke test (`PrivateKey` is never readable again). |
| 2. Exchange Ticket (HTTP API) | HTTP `POST https://<envId>.api.intl.tcloudbasegateway.com/auth/v1/signin/custom` (<https://docs.cloudbase.net/http-api/auth/auth-sign-in-custom>) | `{"provider_id":"custom","ticket":"<private_key_id>/@@/<signed-rs256-jwt>"}` | Success: `200` returning `access_token`, `refresh_token`, `expires_in`. Fail: `401` invalid signature / expired / wrong `env_id` or `private_key_id`. | Decode `access_token` header `kid` against target JWKS and run an RLS-protected read with `Authorization: Bearer <access_token>`. |

### Source Audit & Provider Migration Sequence

1. **Source key-system audit** (<https://supabase.com/docs/guides/auth/signing-keys>):
   - Check whether the source uses Legacy HS256 JWT secret or asymmetric Signing Keys (`ES256`/`RS256`) + JWKS (`/.well-known/jwks.json`), and `anon`/`service_role` vs `sb_publishable_*`/`sb_secret_*`.
   - Before rotating away from legacy HS256 on the source, disable `Verify JWT` on affected Edge Functions and verify JWTs in code via `getClaims()` / JWKS.
2. **Third-party OAuth / SSO** (`supabase.md#manual`):
   - 工具 auth 模块可迁移 `auth.identities` 数据，但不代表 provider 配置、回调域名或 OAuth 凭据已迁移；这些仍需手工重配和真实登录验证。
   - Reconfigure OAuth/SSO providers via `tcb` Auth Provider APIs (`AddProvider`/`CreateCustomAuthProvider` in API index; equivalent MCP `manageAppAuth` / Console); imported email users rebind third-party accounts after sign-in via `linkIdentity`.
3. **Custom Login Ticket issuance gate (verify BEFORE choosing `createTicket()`)**:
   - **Check Auth version & client path**: Verify the client exchange path matches target Auth v4 (`POST /auth/v1/signin/custom` with `provider_id: "custom"` + `ticket`). Do NOT assume every JS SDK helper targets `/auth/v1/signin/custom` without verifying installed SDK behavior (some v4 SDK custom-login helpers target `/custom/login`).
   - **Check custom claims requirements**: `@cloudbase/node-sdk` `app.auth().createTicket(customUserId)` accepts `customUserId` (4–32 chars) and expiry/refresh options only — it has **no custom `claims` or app-scope parameter**. If RLS policies require custom claims, use a controlled server-side identity mapping table (`service_role` write-only + `SECURITY DEFINER` lookup) or an OIDC provider with `CustomClaimsAllowList.N` rather than expecting `createTicket()` to inject claims.
   - Only when Node.js is the backend stack, target Auth version/exchange path is verified, and `customUserId` alone satisfies authorization, use `app.auth().createTicket(customUserId)` ([`../../../auth-nodejs-cloudbase/SKILL.md`](../../../auth-nodejs-cloudbase/SKILL.md)); otherwise sign the RS256 Ticket explicitly against the `/auth/v1/signin/custom` contract.

### JWT secrets 与身份映射边界

不复用源 JWT secret/Signing Keys 或源 anon/service_role JWT。客户端换 Publishable Key，服务端换目标 API Key；自签 JWT 使用目标自定义登录 Ticket。工具只迁 users/identities，不导出签名密钥或自动创建自定义登录私钥。

Supabase UUID 与 customUserId 的约束不是简单字符串裁剪问题：先明确身份映射和 RLS，再设计换票流程；不要自动删 UUID 连字符、重写所有用户 ID/外键或放宽 RLS。目标 SDK 的 auth.getSession 读取会话不等于服务端验签，校验走平台用户接口/JWKS。私钥只在服务端保存，按实际响应处理 TTL。

### Outbound OAuth2 / OIDC IdP Boundary & `/.well-known/*` Interception

If the migrated workload expects CloudBase to act as an **Outbound OAuth2/OIDC Identity Provider** for third-party Relying Parties (distinct from inbound OAuth/SSO login):

- **Implemented endpoints vs missing surfaces**: `pg-auth` exposes `/.well-known/openid-configuration`, `/auth/v1/token` (`authorization_code` / `refresh_token` / `client_credentials` / `device_code`), `/auth/v1/user/me`, `/auth/v1/certs` (JWKS RS256 2048-bit), `/auth/v1/user/authorize`, and `auth.oauth_clients` (Discovery points `authorization_endpoint` to `<baseURL>/oauth/`). However, there is **no built-in hosted consent UI** and **no third-party app self-registration surface** — serving as an outbound IdP requires building a custom OAuth consent frontend or deploying a dedicated IdP.
- **Gateway global pre-Host interception of `/.well-known/*`**: The CloudBase gateway **globally intercepts** `/.well-known/openid-configuration` and `/.well-known/oauth-authorization-server` **before Host routing** (including on custom domains) and proxies them to platform Auth. Any self-hosted OIDC provider or app serving custom `/.well-known/*` discovery metadata on a custom domain MUST plan domain/path separation before cutover.

## Pitfalls

- **Ticket format discrepancy (explicit warning)**: `POST /auth/v1/signin/custom` accepts **`<private_key_id>/@@/<JWT>`** (verified) with `RS256`. The `CreateCustomLoginKey` API doc (`876/130046`) describes `ProviderToken` as `{KeyID}/{algorithm}/{signedJWT}` — do NOT "correct" working `/@@/` Tickets to `/{algorithm}/` without live endpoint verification.
- **Millisecond timestamps in Ticket payload**: `iat`, `exp`, and `expire` are **milliseconds** (not standard JWT seconds). Passing seconds causes immediate expiry rejection; omitting `exp` or setting `0` risks non-expiring replayable tickets; disable automatic second-based `exp` checks in generic JWT libraries when constructing/inspecting Tickets.
- **`uid` format constraint**: `customUserId` MUST be 4–32 characters matching the documented allowed character set (`auth-nodejs-cloudbase/SKILL.md`).
- **RSA 1024-bit key size**: `CreateCustomLoginKey` generates an RSA **1024-bit** PKCS#1 key pair. Node.js 18+ crypto/JWT libraries require `allowInsecureKeySizes` for <2048-bit RSA keys; assess 1024-bit compliance requirements and define key rotation cadence in your ops SOP.
- **Key rotation grace window**: Creating a new custom login key marks existing non-expiring keys to expire after **2 hours**; roll out updated `credentials` to all ticket issuers within that window.
- **Do not hardcode `access_token` TTL**: Rely on `expires_in` returned by `/auth/v1/signin/custom` and implement refresh handling rather than assuming a fixed TTL.
- **Private key boundary**: Never bundle `tcb_custom_login.json` / `PrivateKey` into frontend code, logs, or git repos.

## Verification

1. Confirm target JWKS endpoint (`https://<envId>.api.intl.tcloudbasegateway.com/auth/v1/.well-known/jwks.json`) returns active RS256 signing `kid`(s).
2. For custom login: mint a short-lived Ticket server-side -> exchange via `POST /auth/v1/signin/custom` -> confirm `200` with `access_token` and pass an RLS-protected read using that Bearer token.
3. For third-party login: verify provider enabled (`tcb/GetProviders` / `DescribeCustomAuthProviders` or equivalent `queryAppAuth`) and verify OAuth callback + `linkIdentity` end-to-end.
4. Close out via [`../_shared/acceptance.md`](../_shared/acceptance.md).
