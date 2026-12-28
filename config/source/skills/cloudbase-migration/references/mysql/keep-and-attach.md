# Keep or Attach MySQL

Use this file only after Stage 0 recorded `keep-existing-mysql` or `attach-owned-mysql` in [`index.md`](./index.md). Neither path is a `cloudbase-migrate` run, and neither converts MySQL to PostgreSQL.

## `keep-existing-mysql`

Choose this only when **both** are true:

1. A live probe shows CloudBase MySQL already exists (`queryEnv`, `queryMysqlDatabase(action="getInstanceInfo")`, or `tcb db instance list -e <envId>`).
2. The user explicitly requires the app to stay on MySQL.

Then:

- Maintenance stays on the deprecated MySQL skills and CLI: [`../../../relational-database-mcp-cloudbase/SKILL.md`](../../../relational-database-mcp-cloudbase/SKILL.md), [`../../../relational-database-web-cloudbase/SKILL.md`](../../../relational-database-web-cloudbase/SKILL.md), [`../../../cloudbase-cli/references/mysql.md`](../../../cloudbase-cli/references/mysql.md).
- If the probe returns `MYSQL_NOT_CREATED` / no instance, **stop**. MCP cannot create MySQL (`MYSQL_PROVISION_CLOSED` / provisioning retired from the tool surface). That MCP limit is **not** the same as console eligibility. Route new relational work to PostgreSQL, or switch this request to `convert-to-pg`. Do not destroy anything to "make room" for a new instance.
- Do not load MySQL MCP tools on a PG-mode environment.

### Homogeneous copy (MySQL → MySQL)

If data must move from one MySQL instance to another **and** the target remains MySQL:

| Path | Use when | Do not |
| --- | --- | --- |
| [DTS MySQL → MySQL](https://cloud.tencent.com/document/product/571/58688) | Online / incremental copy inside the MySQL family (MySQL, MariaDB, Percona, TDSQL-C MySQL, TDSQL MySQL) | Reuse [`../_shared/dts.md`](../_shared/dts.md) PostgreSQL templates (`DatabaseType: postgresql`) |
| `mysqldump` / DMC SQL export-import | Offline copy, or CloudBase-hosted MySQL where DMC export is the documented console path | Treat dump/restore as a PostgreSQL conversion |

The migration tool does not create DTS jobs and does not wrap `mysqldump`.

### Account relocation (still MySQL)

Moving CloudBase-hosted MySQL from the CloudBase account into the user's Tencent account is **account relocation**, not MySQL → PG. The database stays MySQL. Follow <https://docs.cloudbase.net/database/configuration/db/tdsql/migrate-to-user-account.md> only after this eligibility/safety gate:

1. Confirm the user explicitly requested account relocation, not a MySQL → PostgreSQL conversion.
2. Confirm the Tencent account **can reinstall** MySQL in the console (create permission). MCP `manageMysqlDatabase` cannot provision; console eligibility must be checked separately.
3. Complete a DMC/SQL export **before** any destroy. A dump file that is present, non-empty, and readable does **not** prove restorability. Restore-validate the dump into a scratch MySQL (or another non-production instance) and confirm the expected tables and row counts come back. Only a successful restore check counts as a restorable backup.
4. Obtain explicit user confirmation that destroy is allowed. Summarize downtime: the guide uninstalls the current database before reinstall.
5. Only then follow the official sequence: DMC export → destroy → reinstall under the user account → DMC import.

If reinstall access is missing, or restore validation has not succeeded, **stop**. Do not recommend destroy/reinstall.

## `attach-owned-mysql`

Choose this when the user wants CloudBase SDK / data-model access and **rows must remain** in a MySQL database they already own. This is attach, not migrate: CloudBase does **not** copy the data.

Follow the live console guide: <https://docs.cloudbase.net/database/configuration/db/tdsql/custom-database.md>.

Constraints from that page (re-read it before writing; do not invent extras):

- The database must be reachable on the **public network**. Intranet-only MySQL is not supported on this path.
- Open the MySQL port (default `3306`) and add **every** CloudBase service IP on that page to the database allowlist.
- Create a dedicated DB user with table privileges. Pass host, user, and password through the console connection form; never write secrets into skill files, commits, or logs.
- After attach, SDK access uses the connection identifier (`app.rdb({ instance, database })` on that guide). Data stays in the user database.

Attach does not change the engine. If the real goal is CloudBase PostgreSQL, leave this path and use [`to-postgresql.md`](./to-postgresql.md).
