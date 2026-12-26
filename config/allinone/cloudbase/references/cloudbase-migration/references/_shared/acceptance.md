# Migration Acceptance Gate (Cross-Source)

Apply this gate at each migration checkpoint and before declaring cutover complete.

## 1. Staged End-to-End (E2E) Acceptance Checkpoints

Do NOT wait until final cutover to discover permission, gateway, or runtime mismatches. Run E2E checks at four mandatory checkpoints:

| Checkpoint | When to Run | What to Verify End-to-End | Issue Triage & Handling |
| --- | --- | --- | --- |
| **CP1: Data & Identity** | Immediately after database & auth import (before app cutover) | Privileged catalog/row readback, **100% full-database sequence alignment (`last_value >= max(pk)`, zero lagging sequences — mandatory after any interrupted/backfilled DTS run; see [`./dts.md`](./dts.md))**, **plus** user-facing role queries (`anon` / `authenticated` / cross-tenant negative case) and real user sign-in token exchange | Missing privilege (`42501`) -> verify schema `USAGE` & table `GRANT`; lagging sequences (`duplicate key` risk) -> align all owned sequences via `setval` and re-audit to 0 lagging; type mismatch -> inspect live helper return types before altering columns; leaked or empty rows -> inspect RLS / access-rule predicates & token claims |
| **CP2: Storage, Compute & Jobs** | Immediately after storage policy, function/service, and scheduled-job setup | Bucket object upload/download under client roles; unauthenticated `401` + authenticated `200` on compute endpoints; incremental streaming check (`curl -N`) where applicable; scheduled job execution history **and** downstream `200` response | Storage denied -> recreate bucket/object policies; `401` token/key mismatch -> verify key issuer/env & explicit `EnvId`; job scheduler `succeeded` without downstream `200` -> inspect downstream gateway/network/extension logs separately |
| **CP3: Real-Client Gateway Smoke** | Pre-cutover staging, using the **actual client SDK / browser / app** (not raw SQL or bare `curl` alone) | Real client flow through the target gateway: sign-in -> CORS preflight -> CRUD / RPC -> storage -> realtime subscribe + live event | Browser CORS block despite `204` preflight -> compare client SDK auto-headers against gateway `Access-Control-Allow-Headers`; realtime subscribe error vs silent miss -> distinguish missing publication/role grant from row-level filtering or propagation delay |
| **CP4: Cutover Freeze & Post-Cutover** | During cutover window and immediately after switching client URL/Key | Verify maintenance freeze fails closed (writes & scheduled jobs blocked cleanly); switch endpoints; re-run full CP1–CP3 suite against production gateway; confirm zero credential leakage in logs/responses | Any `gap` on critical auth, data, or write paths -> **halt cutover and roll back client URL/Key**; fix root cause and re-run all previously passing checkpoints before re-attempting cutover |

### 工具证据的使用

`cloudbase-migrate verify/report` 为 CP1 的结构/行数/哈希/Auth 及 CP2 的 Storage Bucket/对象计数与字节大小、Realtime/cron 元数据提供部分输入，不等于 CP1/CP2 全通过，更不覆盖 CP3/CP4。`functions-manifest.json` 中 built 只证明构建；deployed 仍需真实调用。将每个结果映射到下述七态：双边真实一致才 match，单边探测 pass-single，未执行 unknown/manual，失败 gap。Storage RLS 策略与角色读写、登录/RLS、浏览器与切换验证须另做。

## 2. Pairwise Verification Ledger & Status Enum

For every in-scope capability, record a ledger row: **Criterion | Source Value | Target Value | Diff | Window/TTL | Status**.

Allowed `Status` semantics (7 states):
- `match` — Source and target values are BOTH non-null and match under identical test conditions (NEVER use for single-side checks).
- `pass-single` — Single-side target-only assertion passed (e.g. target gateway 200 or target health probe); kept separate from `match`.
- `gap` — Unexpected mismatch; MUST block sign-off until fixed or explicitly re-scoped.
- `out-of-scope` — Explicitly excluded from the current phase (e.g. 用户明确排除的对象；选择 DTS 时它仍属于本次迁移范围，不能自动排除).
- `manual` — Requires human or role-scoped verification that automation cannot run.
- `blocked` — Confirmed platform/account capability boundary **after** exhausting documented equivalent Cloud API actions, `-e <envId>` CLI commands, and official replacement paths; record exact error code and unblocking condition.
- `unknown` — Indeterminable from available evidence (e.g. missing source/target readback or unexecuted check); record exact reason, never guess.

### Verification Script & Ledger Hygiene (Mandatory)

- **No unconditional statuses**: Never hardcode `match` or `blocked` from static expectations without evaluating live readback values.
- **Null/missing ≠ zero**: If either source or target readback is `null`/unavailable, classify as `unknown` or `manual` — never coerce `null` to `0` or report a false `gap`.
- **Rolling-window & TTL counters**: For cumulative or TTL-bounded metrics (e.g. 6h response logs, job-run history), MUST record the observation time window and TTL; MUST NOT subtract counts across different timestamps.
- **Per-environment output isolation**: Name verification artifacts by canonical target `EnvId` (e.g. `e2e-verify-<envId>.json`) so multi-environment runs never overwrite or cross-contaminate results.

## 3. Mandatory Sign-Off Dimensions

1. **Data & permission readback**: Verify object counts, row counts, sequences, and access control under **both** privileged readback and user-facing roles (unauthenticated / authenticated / cross-tenant negative cases).
2. **Runtime & gateway plane**: Verify actual client/gateway HTTP status codes, CORS preflight, auth error codes, streaming behavior, and target compute responses — database catalog checks alone are NOT sufficient.
3. **Credential & secret hygiene**:
   - No plaintext secrets, private keys, or API Keys in source code, config files, git history, logs, or HTTP responses (per [`../../../cloudbase-platform/references/protocols/sensitive-runtime-data-protection.md`](../../../cloudbase-platform/references/protocols/sensitive-runtime-data-protection.md)).
   - Secret injection verified via metadata readback (key presence + non-zero length) or non-reversible digest probe, never plaintext echo.
4. **Build & artifact lint (when migrating compute)**: 无未解析的 source-runtime 导入；允许工具已内嵌实现的 Deno shim 标识。验证可执行入口/权限，明确 converted 与 container/manual 项，HTTP 必须验证流式响应。

## 4. FAIL Handling

- MUST NOT rewrite or loosen an acceptance assertion to turn a `gap` into `match`.
- If a check fails due to a confirmed platform limitation (after exhausting equivalent channels), record it as `blocked` with exact reproduction evidence and expected pass condition rather than marking it passed.
- Re-run all prior passing checks after any remediation that touches permissions, gateway config, or schema.

## 5. Cleanup Obligations

Before closing a migration run or dry-run drill, clean up temporary artifacts and report any intentional residuals explicitly:

1. **Scheduled probe jobs**: Run `SELECT cron.unschedule('<probe-job-name>');` so probe jobs do not continue firing after verification.
2. **Temporary compute & keys**: Delete temporary probe functions and revoke short-lived probe API Keys (`tcb/DeleteApiKey`) once production credentials are verified.
3. **Scratch DB objects**: Drop temporary test schemas/tables if created solely for smoke verification.
4. **Incomplete resumable uploads**: When large-file TUS uploads were used, ensure bucket lifecycle rules are configured to purge aborted multipart fragments and incomplete (`Tus-Complete=false`) objects.
5. **Residual inventory**: Include a concise "Residuals" list in the close-out summary naming any retained migrations, keys, or objects and their owners.
