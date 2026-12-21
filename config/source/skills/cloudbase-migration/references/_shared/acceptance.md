# Migration Acceptance Gate (Cross-Source)

Apply this gate after each migration stage and before declaring migration complete.

## 1. Pairwise Verification Ledger

For every in-scope capability, record a pairwise row: **Criterion | Source Value | Target Value | Diff | Status**.

Allowed `Status` semantics:
- `match` — Source and target behavior/counts/errors match under identical test conditions.
- `gap` — Unexpected mismatch; MUST block sign-off until fixed or explicitly re-scoped.
- `out-of-scope` — Explicitly excluded from the current phase (e.g. DTS full-volume path).
- `manual` — Requires human or role-scoped verification that automation cannot run.
- `blocked` — Blocked on platform/account capability or external prerequisite; record exact error code and unblocking condition.

## 2. Mandatory Sign-Off Dimensions

1. **Data & permission readback**: Verify object counts, row counts, sequences, and access control under **both** privileged readback and user-facing roles (e.g. unauthenticated / authenticated / cross-tenant negative cases).
2. **Runtime & gateway plane**: Verify actual client/gateway HTTP status codes, CORS preflight, auth error codes, and target compute responses — database catalog checks alone are NOT sufficient.
3. **Credential & secret hygiene**:
   - No plaintext secrets, private keys, or API Keys in source code, config files, git history, logs, or HTTP responses (per [`../../../cloudbase-platform/references/protocols/sensitive-runtime-data-protection.md`](../../../cloudbase-platform/references/protocols/sensitive-runtime-data-protection.md)).
   - Secret injection verified via metadata readback (key presence + non-zero length) or non-reversible digest probe, never plaintext echo.
4. **Build & artifact lint (when migrating compute)**: Zero source-runtime leftovers, executable entrypoints/permissions verified, explicit manifest of converted vs `NEEDS_HUMAN` units.

## 3. FAIL Handling

- MUST NOT rewrite or loosen an acceptance assertion to turn a `gap` into `match`.
- If a check fails due to a confirmed platform limitation or known defect, record it as `blocked` with exact reproduction evidence and expected pass condition rather than marking it passed.
- Re-run all prior passing checks after any remediation that touches permissions, gateway config, or schema.
