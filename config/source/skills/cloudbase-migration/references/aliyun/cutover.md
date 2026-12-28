# Aliyun identity, secrets, and cutover

These are **checklists**, not migrators. `cloudbase-migrate verify` cannot prove RAM, IDaaS, DNS, ICP, or TLS. CP3/CP4 stay `manual` until evidenced. See [`../_shared/acceptance.md`](../_shared/acceptance.md).

## RAM vs application Auth

RAM is cloud IAM. It maps to Tencent **CAM**, not CloudBase end-user Auth.

- Inventory RAM users/roles/policies the **migration operator** needs (OSS read, RDS read, FC read). Target writes use Tencent CAM via [`../../../cloud-api-operations/SKILL.md`](../../../cloud-api-operations/SKILL.md).
- Never copy an Aliyun AccessKey into CloudBase env, function code, or `rclone.conf`.
- Application runtime on CloudBase uses a CloudBase API Key (`manageAppAuth createApiKey` → `CLOUDBASE_APIKEY`) or Tencent AK/SK for Manager SDK — not RAM keys.
- Rotate operator keys after cutover. Examples in this skill pack must not contain secret values.

## Application identity

| Source | CloudBase | Notes |
| --- | --- | --- |
| Generic PG app with its own `users` table | Keep the table on the PostgreSQL path; login stays in the app **or** bridge with Auth v4 **RS256 custom tickets** ([`../../../auth-nodejs-cloudbase/SKILL.md`](../../../auth-nodejs-cloudbase/SKILL.md)) | Password hashes are not a CloudBase Auth import |
| IDaaS / OIDC / SAML | Reconfigure IdP on CloudBase Auth v4 ([`../../../auth-tool-cloudbase/SKILL.md`](../../../auth-tool-cloudbase/SKILL.md)); users re-login or ticket-bridge | Gateway intercepts `/.well-known/openid-configuration` — custom-domain OIDC IdP is a gap |
| Hosted Supabase Auth | Only if Stage 0 proves official-like `auth.users` + Auth API; else treat as generic PG + manual Auth | Do not copy HS256 custom-login samples |
| SMS / email | CloudBase providers must be enabled before client work | [`../../../auth-tool-cloudbase/SKILL.md`](../../../auth-tool-cloudbase/SKILL.md) |

## DNS / CDN / TLS / ICP

1. Lower TTL before freeze.
2. Bind CloudBase gateway custom domain via `manageGateway` + SSL `certificateId` ([`../../../cloud-api-operations/references/recipes/custom-domain.md`](../../../cloud-api-operations/references/recipes/custom-domain.md)). Default `accessType=DIRECT`; `EO` needs 标准版+ and resource-point billing. Do **not** newly bind legacy `CDN` access type.
3. Mainland custom domains need **ICP**. The agent often cannot write `dnspod` / `ba` — record `manual`.
4. OSS CDN / Aliyun CDN custom domain is **not** the same as a CloudBase gateway domain or a `pgstore` public URL. Rebuild Bucket Policy / hotlink protection on Tencent COS+CDN if staying on Direct COS.
5. TLS: re-issue or upload the cert on Tencent SSL; do not assume Aliyun certs transfer.

## Freeze, switch, rollback

1. Write freeze (and scheduled jobs) at CP4; confirm writes fail closed.
2. DNS switch to the CloudBase gateway / hosting endpoint.
3. Real-client CP3 on the production gateway.
4. Rollback = revert DNS and keep the Aliyun origin until soak.

Tool `verify` is `out-of-scope` for OSS-to-COS, MySQL sources, and compute. Record those rows explicitly; do not mark them `match` from a successful unrelated module.
