# Migration Preflight (Read-Only, Cross-Source)

Complete all checks below in **read-only mode** before modifying any target CloudBase environment.

## 1. Site, Cloud API & Tooling Pointers

- **Site confirmation (domestic vs international)**: MUST settle site before login or env binding (refer to the `cloudbase` entry guideline's `site-onboarding.md`).
- **Cloud API first-class control plane**: Confirm caller identity before any control-plane write or CAM grant using `sts` / `GetCallerIdentity` (`2018-08-13`), and resolve every Action/Version/parameter from the official API index (<https://docs.cloudbase.net/ai/cloudbase-ai-toolkit/api-reference.md>) -> [`../../../cloud-api-operations/SKILL.md`](../../../cloud-api-operations/SKILL.md) and [`../../../cloud-api-operations/references/calling-methods.md`](../../../cloud-api-operations/references/calling-methods.md).
  - Interactive session call: `callCloudApi(service="<service>", action="<Action>", version="<Version>", params={...})` (`region` is top-level, never inside `params`).
  - Equivalent HTTP API 3.0 call: `POST /`, `Host: <service>.tencentcloudapi.com`, `X-TC-Action: <Action>`, `X-TC-Version: <Version>`, signed with TC3-HMAC-SHA256 (keys participate in signature only, never in request body).
  - **API first boundary**: If an Action is not in the official API index or product API docs, MUST NOT guess Action names.
- **Equivalent MCP / CLI channels**: Where verified to honor target `EnvId`, dedicated MCP tools or `tcb` CLI ([`../../../cloudbase-cli/SKILL.md`](../../../cloudbase-cli/SKILL.md)) MAY be used as equivalent channels (refer to `cloudbase` entry guideline's `tooling-fallback.md` when MCP is unavailable).

## 2. Target Environment Hard Checks

- Resolve any alias/nickname to the canonical full `EnvId`; MUST pass `EnvId` explicitly on every `tcb` write and read back `Namespace` / target env metadata to verify writes landed in the intended environment.
- Confirm required backend capabilities (database engine, auth version, storage, compute tier) match the source guide's prerequisites before starting writes.
- Complete safety & security protocol checks:
  - [`../../../cloudbase-platform/references/protocols/change-safety-protocol.md`](../../../cloudbase-platform/references/protocols/change-safety-protocol.md)
  - [`../../../cloudbase-platform/references/protocols/deployment-gate.md`](../../../cloudbase-platform/references/protocols/deployment-gate.md)
  - [`../../../cloudbase-platform/references/protocols/sensitive-runtime-data-protection.md`](../../../cloudbase-platform/references/protocols/sensitive-runtime-data-protection.md)

## 3. Read-Only Source Inventory Dimensions

Before writing migration scripts or code, run a **read-only inventory** across the source project covering:

1. **Compute entrypoints & dependencies**: function/service count, entrypoint shapes, runtime/package specifiers, shared modules, static assets.
2. **Auth & access control**: auth modes, public vs authenticated endpoints, gateway vs in-code verification, third-party IdPs.
3. **Credential categories**: client publishable vs server admin keys, secret injection channels (env vars vs request headers), rotation constraints.
4. **Data & storage scope**: schemas/collections, extensions, RLS/security rules, storage buckets & object policies, scheduled jobs/webhooks.
5. **Network & egress**: public HTTPS vs private/VPC targets, fixed egress IP or mTLS requirements, direct DB TCP clients.

**Redaction MUST**: During inventory, output key names, prefixes/categories, counts, and target hosts/ports only. MUST NOT output plaintext secrets, private keys, JWT/cookie values, JWK private material, or database passwords.
