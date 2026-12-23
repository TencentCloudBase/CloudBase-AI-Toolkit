# PostgreSQL DTS Migration: Pre-Flight, Failure Triage & Sequence Alignment

## When to use

Use when migrating medium or large PostgreSQL databases (multi-schema, large row counts / multi-GB tables, or online full + incremental replication) into CloudBase PG via **Tencent Cloud DTS**, or when diagnosing and remediating a failed DTS schema-initialization or full-migration run.

Applicable across any PostgreSQL source (Supabase, self-hosted PG, managed RDS PG) targeting CloudBase PG.

## Pre-Flight Checks (Run at T-0 Before Creating / Starting DTS)

Run all three read-only checks against the **live source database** immediately before submitting the DTS object list.

### 1. Live Physical-Table Diff (Prevent Step-1 `Table not found`)

Do **not** feed a days-old inventory spreadsheet or application metadata registry directly into DTS. If even one listed table was dropped (e.g., an old backup table) or has no backing physical relation, DTS aborts during **Step 1 (Schema Initialization)** before data migration begins, leaving hundreds of empty tables behind on the target.

Diff your planned table list against live source relations at T-0:

```sql
SELECT n.nspname AS schema_name,
       c.relname AS table_name,
       c.relkind
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
ORDER BY 1, 2;
```

Remove any table absent from the live catalog before starting DTS.

### 2. Volatile / Rolling-Window `CHECK` Constraints (Prevent Historical-Row Rejection)

Rows that were valid at write time can age past a rolling time-window `CHECK` constraint (e.g., `CHECK (created_at >= now() - interval '90 days')`). When DTS creates that constraint during Step 1 and streams historical rows in Step 2, target PostgreSQL rejects the older rows, rolling back the table to 0 rows and aborting the entire DTS job.

Scan the source database before starting DTS:

```sql
SELECT n.nspname AS schema_name,
       c.relname AS table_name,
       con.conname AS constraint_name,
       pg_get_constraintdef(con.oid) AS definition
FROM pg_constraint con
JOIN pg_class c ON c.oid = con.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE con.contype = 'c'
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND pg_get_constraintdef(con.oid) ~* '(now|current_timestamp|current_date|clock_timestamp|statement_timestamp|transaction_timestamp)\s*\(?'
ORDER BY 1, 2, 3;
```

For any matched constraint, plan either to defer constraint creation until after full import or to drop-backfill-recreate it using `NOT VALID` (see Case C below).

### 3. Oversized Table Isolation (Blast-Radius Control)

Identify oversized tables on the source before batching DTS jobs:

```sql
SELECT schemaname,
       relname AS table_name,
       n_live_tup AS est_rows,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size
FROM pg_stat_user_tables
ORDER BY pg_total_relation_size(relid) DESC
LIMIT 30;
```

Split very large tables (e.g., tens of millions of rows or >10 GB) out of multi-table batches into **dedicated high-spec (`Large` or higher) single-table DTS jobs**. A long-running stream disconnect (`An I/O error occurred while sending to the backend`) on one giant table will otherwise abort the entire batch and block sequence finalization for every other table in that job.

## Failure Triage Workflow (Diagnose Before Retrying)

Never blindly wipe and re-run a multi-GB DTS migration after a failure. Follow this 3-step boundary check first:

1. **Pinpoint failure stage & exact failing object(s)**: Inspect DTS progress (e.g. `dts` `DescribeProgress` or task progress detail) to identify whether the job stopped in **Step 1 (Schema Initialization)** or **Step 2 (Full Migration)** and list the exact failed object count (often only 1–2 tables out of hundreds or thousands).
2. **Audit live target state**:
   - Compare populated table count and row counts on target vs source to confirm whether remaining tables already landed completely.
   - Audit **every** owned sequence on target (see the mandatory sequence check below) — do not assume sequences advanced for tables whose data succeeded.
3. **Apply the matching targeted remediation**:

### Case A — Failed in Step 1 (`Table not found` / Missing Source Table)

- **State**: Step 2 never started; target holds only empty initialized tables.
- **Remediation**:
  1. Remove the missing/dropped table(s) from the DTS object list (re-run the T-0 `pg_class` diff).
  2. Drop **only** the empty tables created by the aborted initialization on target (**preserve existing platform, system, and probe tables** — never drop the entire database/schema blindly).
  3. Re-run the cleaned DTS job.

### Case B — Failed in Step 2 (Oversized Table I/O Disconnect)

- **Symptom**: One large table fails after extended streaming with an I/O error (e.g. `An I/O error occurred while sending to the backend`), while remaining tables in the job are already populated.
- **Remediation**:
  1. Confirm remaining tables on target match source row counts (avoid re-transferring unaffected GBs of data).
  2. Drop or truncate **only** the single incomplete target table.
  3. Run a dedicated high-spec (`Large`+) single-table DTS job to backfill that table.
  4. **Run Mandatory Full-Database Sequence Alignment** below.

### Case C — Failed in Step 2 (Rolling-Window `CHECK` Constraint Rejection)

- **Symptom**: Affected table(s) roll back to 0 rows because historical rows violate a `now()` / time-window `CHECK` constraint, aborting the DTS job.
- **Remediation**:
  1. Temporarily drop the time-window `CHECK` constraint on the affected target table(s):
     `ALTER TABLE <schema>.<table> DROP CONSTRAINT <constraint_name>;`
  2. Backfill the full historical rows for those table(s) via single-table DTS (or clean dump/load).
  3. Recreate the constraint with **`NOT VALID`** so existing historical rows remain intact while all future writes are still enforced (without locking for full-table re-validation):
     ```sql
     ALTER TABLE <schema>.<table>
       ADD CONSTRAINT <constraint_name>
       CHECK (<original_check_expression>) NOT VALID;
     ```
  4. **Run Mandatory Full-Database Sequence Alignment** below.

## Mandatory Gate: Full-Database Sequence Alignment After Any Interrupted DTS Run

> **Critical DTS Behavior**: DTS advances PostgreSQL sequences (`serial` / `identity`) in its finalization step **after** full data migration finishes. If a DTS job aborts midway because of **even one table**, every other table in that job may be 100% populated while **0% of target sequences have been advanced** (remaining at initial value `1`). Cutting over without aligning sequences causes immediate `duplicate key value violates unique constraint` errors on the first application `INSERT`.

### 1. Read-Only Audit (Check Every Owned Sequence — Never Spot-Check Only)

```sql
DO $$
DECLARE
  rec RECORD;
  max_val BIGINT;
  seq_last BIGINT;
  seq_called BOOLEAN;
  lagging INT := 0;
BEGIN
  FOR rec IN
    SELECT n.nspname AS schema_name,
           t.relname AS table_name,
           a.attname AS col_name,
           sn.nspname AS seq_schema,
           s.relname AS seq_name
    FROM pg_class s
    JOIN pg_namespace sn ON sn.oid = s.relnamespace
    JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
    JOIN pg_class t ON t.oid = d.refobjid AND t.relkind IN ('r', 'p')
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
    WHERE s.relkind = 'S'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  LOOP
    EXECUTE format('SELECT MAX(%I)::bigint FROM %I.%I', rec.col_name, rec.schema_name, rec.table_name)
      INTO max_val;
    EXECUTE format('SELECT last_value, is_called FROM %I.%I', rec.seq_schema, rec.seq_name)
      INTO seq_last, seq_called;
    IF max_val IS NOT NULL AND (NOT seq_called OR seq_last < max_val) THEN
      lagging := lagging + 1;
      RAISE NOTICE 'LAGGING %.% -> %.% (seq_last=%, is_called=%, max_val=%)',
        rec.seq_schema, rec.seq_name, rec.schema_name, rec.table_name, seq_last, seq_called, max_val;
    END IF;
  END LOOP;
  RAISE NOTICE 'Total lagging sequences: %', lagging;
END $$;
```

### 2. Align All Owned Sequences with `setval` (Run Only After Explicit Confirmation)

After all backfilled tables are populated and before cutover, align every owned sequence in user schemas (handles both empty and populated tables safely):

```sql
DO $$
DECLARE
  rec RECORD;
  max_val BIGINT;
BEGIN
  FOR rec IN
    SELECT n.nspname AS schema_name,
           t.relname AS table_name,
           a.attname AS col_name,
           sn.nspname AS seq_schema,
           s.relname AS seq_name
    FROM pg_class s
    JOIN pg_namespace sn ON sn.oid = s.relnamespace
    JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
    JOIN pg_class t ON t.oid = d.refobjid AND t.relkind IN ('r', 'p')
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
    WHERE s.relkind = 'S'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  LOOP
    EXECUTE format('SELECT MAX(%I)::bigint FROM %I.%I', rec.col_name, rec.schema_name, rec.table_name)
      INTO max_val;
    PERFORM setval(
      format('%I.%I', rec.seq_schema, rec.seq_name),
      GREATEST(COALESCE(max_val, 1), 1),
      max_val IS NOT NULL
    );
  END LOOP;
END $$;
```

Re-run the Step 1 read-only audit immediately afterwards and require **`Total lagging sequences: 0`** before passing CP1 in [`./acceptance.md`](./acceptance.md).

## Pitfalls

- **Treating a 1-table failure as a 1-table fix**: Fixing only the failed table without running full-database `setval` alignment leaves every other table's sequences stuck at `1`.
- **Re-adding a time-window `CHECK` constraint without `NOT VALID`**: Plain `ADD CONSTRAINT ... CHECK (...)` scans and rejects all migrated historical rows immediately.
- **Skipping T-0 `pg_class` verification**: Even a single dropped temp/backup table in a static list kills Step 1 and forces cleanup of hundreds of empty target tables.
- **Over-broad target cleanup after Step-1 failure**: Only drop the exact empty tables created by the aborted DTS initialization; preserve existing probe, extension, or platform tables on the target instance.
