# Migration Preflight (Read-Only, Cross-Source)

Complete all checks below in **read-only mode** before modifying any target CloudBase environment.

## 1. Site, Cloud API & Tooling Pointers

- **Site confirmation (domestic vs international)**: MUST settle site before login or env binding (refer to the `cloudbase` entry guideline's `site-onboarding.md`).
- **Cloud API first-class control plane**: Confirm caller identity before any control-plane write or CAM grant using `sts` / `GetCallerIdentity` (`2018-08-13`), and resolve every Action/Version/parameter from the official API index (<https://docs.cloudbase.net/ai/cloudbase-ai-toolkit/api-reference.md>) -> [`../../../cloud-api-operations/SKILL.md`](../../../cloud-api-operations/SKILL.md) and [`../../../cloud-api-operations/references/calling-methods.md`](../../../cloud-api-operations/references/calling-methods.md).
  - Interactive session call: `callCloudApi(service="<service>", action="<Action>", version="<Version>", params={...})` (`region` is top-level, never inside `params`).
  - Equivalent HTTP API 3.0 call: `POST /`, `Host: <service>.tencentcloudapi.com`, `X-TC-Action: <Action>`, `X-TC-Version: <Version>`, signed with TC3-HMAC-SHA256 (keys participate in signature only, never in request body).
  - **API first boundary**: If an Action is not in the official API index or product API docs, MUST NOT guess Action names.
- **Equivalent MCP / CLI channels**:
  - Dedicated MCP tools or `tcb` CLI ([`../../../cloudbase-cli/SKILL.md`](../../../cloudbase-cli/SKILL.md)) MAY be used as equivalent channels where verified to honor target `EnvId` (refer to `cloudbase` entry guideline's `tooling-fallback.md` when MCP is unavailable).
  - **CLI hard rules**: Before any CLI write, run `tcb env list` to confirm the credential-bound environment, and pass global `-e <envId>` on every command to avoid `ENV_ID_MISMATCH` / `ENV_TYPE_UNKNOWN`. Read `tcb <subcommand> --help` when an environment-specific command is rejected (use documented replacement subcommands instead of marking `blocked`).
  - **Credential hygiene in shell**: Pass database URLs, API Keys, and tokens via environment variables, never inline in CLI command arguments (avoids shell history and process-list exposure).

## 2. Target Environment Hard Checks & Early-Stop Gate

- Resolve any alias/nickname to the canonical full `EnvId`; MUST pass `EnvId` explicitly on every `tcb` write and read back `Namespace` / target env metadata to verify writes landed in the intended environment.
- **Executable capability probe & early stop**: Run the source guide's read-only capability probe before attempting any write. If a required platform endpoint returns `ENV_FEATURE_NOT_SUPPORTED` (or equivalent capability refusal), stop early on dependent stages rather than running doomed write attempts, and evaluate documented native/equivalent channels before marking any stage `blocked`.
- **Dry-run & resumable stages**: Preview schema/destructive actions before applying (plan/dry-run mode), preserve existing target objects by default (MUST NOT `TRUNCATE` or drop target data unless explicitly approved), and run migration in independently resumable stages (`database` -> `storage` -> `compute`).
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
6. **MySQL source target plane** (when the source is MySQL): record exactly one of `keep-existing-mysql` | `attach-owned-mysql` | `convert-to-pg` per [`../mysql/index.md`](../mysql/index.md). Default for a PG-mode target is `convert-to-pg` unless the user explicitly keeps MySQL. Do not start `cloudbase-migrate` against a MySQL URL.

**Redaction MUST**: During inventory, output key names, prefixes/categories, counts, and target hosts/ports only. MUST NOT output plaintext secrets, private keys, JWT/cookie values, JWK private material, or database passwords.
