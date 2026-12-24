export const PLATFORM_SCHEMAS = new Set([
  'auth',
  'storage',
  'extensions',
  'realtime',
  'supabase_functions',
  'supabase_migrations',
  'graphql',
  'graphql_public',
  'vault',
  'pgsodium',
  'pgsodium_masks',
  'net',
  'cron',
  '_realtime',
  '_analytics',
  'pgbouncer',
]);

export function isSystemSchema(name: string): boolean {
  return (
    name === 'pg_catalog' ||
    name === 'information_schema' ||
    name.startsWith('pg_toast') ||
    name.startsWith('pg_temp')
  );
}

/** 来自 cloudbase-docs/docs/database/postgresql/supported-extensions.md 的扩展清单。 */
export const SUPPORTED_EXTENSIONS = new Set(
  (
    'address_standardizer,address_standardizer_data_us,age,amcheck,autoinc,bloom,bool_plperl,btree_gin,btree_gist,' +
    'chkpass,citext,cos_fdw,count_distinct,cube,dblink,decoderbufs,dict_int,dict_xsyn,earthdistance,fuzzystrmatch,' +
    'hll,hstore,hstore_plperl,hypopg,imgsmlr,insert_username,intagg,intarray,isn,jsonb_plperl,lo,ltree,moddatetime,' +
    'uuid-ossp,' +
    'mysql_fdw,pageinspect,pg_bigm,pg_buffercache,pg_cron,pg_freespacemap,pg_hashids,pg_hint_plan,pg_ivm,pg_jieba,' +
    'pg_partman,pg_prewarm,pg_repack,pg_similarity,pg_sphere,pg_squeeze,pg_stat_log,pg_stat_statements,pg_surgery,' +
    'pg_trgm,pg_visibility,pg_walinspect,pgagent,pgaudit,pgcrypto,pglogical,pglogical_origin,pgrouting,pgrowlocks,' +
    'pgstattuple,pldbgapi,plperl,plpgsql,pltcl,plv8,postgis,postgis_raster,postgis_sfcgal,postgis_tiger_geocoder,' +
    'postgis_topology,postgres_fdw,rdkit,rds_server_handler,refint,roaringbitmap,rum,seg,sequential_uuids,smlar,' +
    'sslinfo,starrocks_fdw,tablefunc,tcn,tencentdb_ai,tencentdb_failover_slot,tencentdb_scf,tencentdb_index_advisor,' +
    'tencentdb_serverless,tencentdb_sql_throttling,tencentdb_superuser,tencentdb_system_stat,tencentdb_wal_stat,' +
    'timescaledb,topn,tsm_system_rows,tsm_system_time,unaccent,vector,vectorscale,xml2,zhparser'
  ).split(','),
);

export function matchesTablePattern(
  schema: string,
  table: string,
  patterns: string[] | undefined,
): boolean {
  if (!patterns || patterns.length === 0) return false;
  const full = `${schema}.${table}`;
  return patterns.some((p) => p === full || p === table || p === `${schema}.*` || p === '*');
}

export function isTableSelected(
  schema: string,
  table: string,
  include: string[] | undefined,
  exclude: string[] | undefined,
): boolean {
  if (exclude && matchesTablePattern(schema, table, exclude)) return false;
  if (include && include.length > 0) return matchesTablePattern(schema, table, include);
  return true;
}

export interface RewriteResult {
  sql: string;
  rewrites: string[];
}

/**
 * CloudBase 的 auth.uid() 返回 text，Supabase 返回 uuid。
 * 策略/检查约束里 uuid 列直接和 auth.uid() 比较会报 operator does not exist，
 * 需要把该比较里的 auth.uid() 改写为 auth.uid()::uuid。
 */
export function rewriteAuthUidCasts(expression: string, _columnTypes?: Map<string, string>): RewriteResult {
  const rewrites: string[] = [];
  // Supabase 的 auth.uid() 返回 uuid，CloudBase 返回 text。
  // 在源端合法的 Supabase SQL 中 auth.uid() 只会按 uuid 语义参与运算，
  // 因此在策略、CHECK 约束和函数体中统一补 ::uuid 以还原源端语义。
  const sql = expression.replace(/auth\.uid\(\)(?!\s*::)/g, (match) => {
    rewrites.push(match);
    return 'auth.uid()::uuid';
  });
  return { sql, rewrites };
}
