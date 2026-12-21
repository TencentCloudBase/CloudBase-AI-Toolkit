# Migration Acceptance Gate (Cross-Source)

Apply this gate at each migration checkpoint and before declaring cutover complete.

## 1. Staged End-to-End (E2E) Acceptance Checkpoints

Do NOT wait until final cutover to discover permission, gateway, or runtime mismatches. Run E2E checks at four mandatory checkpoints:

| Checkpoint | When to Run | What to Verify End-to-End | Issue Triage & Handling |
| --- | --- | --- | --- |
| **CP1: Data & Identity** | Immediately after database & auth import (before app cutover) | Privileged catalog/row/sequence readback **plus** user-facing role queries (`anon` / `authenticated` / cross-tenant negative case) and real user sign-in token exchange | Missing privilege (`42501`) -> verify schema `USAGE` & table `GRANT`; type mismatch -> inspect live helper return types before altering columns; leaked or empty rows -> inspect RLS / access-rule predicates & token claims |
| **CP2: Storage, Compute & Jobs** | Immediately after storage policy, function/service, and scheduled-job setup | Bucket object upload/download under client roles; unauthenticated `401` + authenticated `200` on compute endpoints; incremental streaming check (`curl -N`) where applicable; scheduled job execution history **and** downstream `200` response | Storage denied -> recreate bucket/object policies; `401` token/key mismatch -> verify key issuer/env & explicit `EnvId`; job scheduler `succeeded` without downstream `200` -> inspect downstream gateway/network/extension logs separately |
| **CP3: Real-Client Gateway Smoke** | Pre-cutover staging, using the **actual client SDK / browser / app** (not raw SQL or bare `curl` alone) | Real client flow through the target gateway: sign-in -> CORS preflight -> CRUD / RPC -> storage -> realtime subscribe + live event | Browser CORS block despite `204` preflight -> compare client SDK auto-headers against gateway `Access-Control-Allow-Headers`; realtime subscribe error vs silent miss -> distinguish missing publication/role grant from row-level filtering or propagation delay |
| **CP4: Cutover Freeze & Post-Cutover** | During cutover window and immediately after switching client URL/Key | Verify maintenance freeze fails closed (writes & scheduled jobs blocked cleanly); switch endpoints; re-run full CP1–CP3 suite against production gateway; confirm zero credential leakage in logs/responses | Any `gap` on critical auth, data, or write paths -> **halt cutover and roll back client URL/Key**; fix root cause and re-run all previously passing checkpoints before re-attempting cutover |

## 2. Pairwise Verification Ledger

For every in-scope capability, record a pairwise row: **Criterion | Source Value | Target Value | Diff | Status**.

Allowed `Status` semantics:
- `match` — Source and target behavior/counts/errors match under identical test conditions.
- `gap` — Unexpected mismatch; MUST block sign-off until fixed or explicitly re-scoped.
- `out-of-scope` — Explicitly excluded from the current phase (e.g. DTS full-volume path).
- `manual` — Requires human or role-scoped verification that automation cannot run.
- `blocked` — Blocked on platform/account capability or external prerequisite; record exact error code and unblocking condition.

## 3. Mandatory Sign-Off Dimensions

1. **Data & permission readback**: Verify object counts, row counts, sequences, and access control under **both** privileged readback and user-facing roles (unauthenticated / authenticated / cross-tenant negative cases).
2. **Runtime & gateway plane**: Verify actual client/gateway HTTP status codes, CORS preflight, auth error codes, streaming behavior, and target compute responses — database catalog checks alone are NOT sufficient.
3. **Credential & secret hygiene**:
   - No plaintext secrets, private keys, or API Keys in source code, config files, git history, logs, or HTTP responses (per [`../../../cloudbase-platform/references/protocols/sensitive-runtime-data-protection.md`](../../../cloudbase-platform/references/protocols/sensitive-runtime-data-protection.md)).
   - Secret injection verified via metadata readback (key presence + non-zero length) or non-reversible digest probe, never plaintext echo.
4. **Build & artifact lint (when migrating compute)**: Zero source-runtime leftovers, executable entrypoints/permissions verified, explicit manifest of converted vs `NEEDS_HUMAN` units.

## 4. FAIL Handling

- MUST NOT rewrite or loosen an acceptance assertion to turn a `gap` into `match`.
- If a check fails due to a confirmed platform limitation or known defect, record it as `blocked` with exact reproduction evidence and expected pass condition rather than marking it passed.
- Re-run all prior passing checks after any remediation that touches permissions, gateway config, or schema.
