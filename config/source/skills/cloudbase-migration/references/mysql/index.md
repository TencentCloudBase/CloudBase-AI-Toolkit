# MySQL Source Router

Use this guide when the source is MySQL (CloudBase MySQL, TencentDB MySQL, RDS/CDB MySQL, self-hosted MySQL/MariaDB, or a MySQL dump). This is a **skill router**, not a `cloudbase-migrate` provider.

`@cloudbase/migration-tool` stays PostgreSQL-only. The registered `cloudbase-migrate` provider is `supabase`. Do **not** pass a MySQL URL, dump, or `--source-provider mysql` into `cloudbase-migrate`. Do **not** register `source.provider: mysql`.

Supabase and Neon keep the same mature boundary: homogeneous PostgreSQL import is automated or dump-based; MySQL conversion is an external `pgloader` guide, not a first-class migrate engine.

## Stage 0: pick one target plane

Record exactly one of:

| Plane | When to choose | Next doc |
| --- | --- | --- |
| `keep-existing-mysql` | The environment **already has** CloudBase MySQL and the app must stay on MySQL | [`keep-and-attach.md`](./keep-and-attach.md) |
| `attach-owned-mysql` | The user wants CloudBase SDK access while rows **stay** in a user-owned MySQL | [`keep-and-attach.md`](./keep-and-attach.md) |
| `convert-to-pg` | Target is CloudBase PostgreSQL (default for new relational work and PG-mode environments) | [`to-postgresql.md`](./to-postgresql.md) |

Default when the user does **not** insist on MySQL: **`convert-to-pg`**. Keep and attach are explicit exceptions.

```text
MySQL source
 ├─ Target env already has CloudBase MySQL AND app must stay on MySQL
 │    → keep-existing-mysql
 ├─ User wants CloudBase SDK access but data must remain in their MySQL
 │    → attach-owned-mysql (no row copy)
 └─ Target is CloudBase PG (default)
      → convert-to-pg via pgloader or mysqldump + dialect rewrite
```

Example Stage 0 record:

```text
source: mysql
targetPlane: convert-to-pg
reason: PG-mode environment; user did not require keeping MySQL
cli: do not run cloudbase-migrate against the MySQL URL
```

## Hard fences

- MySQL maintenance (SQL, schema, permissions, `tcb db`) is **not** this skill. After `keep-existing-mysql` is confirmed, load [`../../../relational-database-mcp-cloudbase/SKILL.md`](../../../relational-database-mcp-cloudbase/SKILL.md), [`../../../relational-database-web-cloudbase/SKILL.md`](../../../relational-database-web-cloudbase/SKILL.md), or [`../../../cloudbase-cli/references/mysql.md`](../../../cloudbase-cli/references/mysql.md).
- New MySQL provisioning is closed. Do not recommend creating MySQL for a new relational database.
- [`../_shared/dts.md`](../_shared/dts.md) is **PostgreSQL → PostgreSQL only**. Do not apply those JSON templates (`SrcDatabaseType` / `DstDatabaseType` / `DatabaseType`: `postgresql`) to a MySQL source.
- Tencent Cloud DTS **data migration into PostgreSQL** is PostgreSQL → PostgreSQL only ([supported databases](https://cloud.tencent.com/document/product/571/58686)). Homogeneous MySQL copy uses [MySQL → MySQL DTS](https://cloud.tencent.com/document/product/571/58688) or dump/restore.
- DTS **data sync** from TencentDB MySQL to **TDSQL PostgreSQL V2** is a different, ticket-gated, DML-only product mode. CloudBase PostgreSQL 17 is not documented as that target. Do not present it as the default MySQL → CloudBase PG path.
- `cloudbase-migrate verify` is `out-of-scope` for a MySQL source. Row counts, app smoke, and cutover stay `manual` until evidenced. Do not skip CP3/CP4 in [`../_shared/acceptance.md`](../_shared/acceptance.md).
- After a successful `convert-to-pg`, app and RLS work routes to [`../../../postgresql-development-cloudbase/SKILL.md`](../../../postgresql-development-cloudbase/SKILL.md). Do not use MySQL MCP tools on the PG target.

## Official links (read, do not copy bodies)

- Attach owned MySQL: <https://docs.cloudbase.net/database/configuration/db/tdsql/custom-database.md>
- Move CloudBase-hosted MySQL into the user Tencent account: <https://docs.cloudbase.net/database/configuration/db/tdsql/migrate-to-user-account.md>
- DTS supported databases: <https://cloud.tencent.com/document/product/571/58686>
- DTS MySQL → MySQL: <https://cloud.tencent.com/document/product/571/58688>
- pgloader MySQL reference: <https://pgloader.readthedocs.io/en/latest/ref/mysql.html>
