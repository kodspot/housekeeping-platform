-- One line per table, column, index, constraint ... of this database, to compare a copy with its original.
-- Rows: number + a fingerprint that does not depend on their order (two sums of each row's md5).
-- The settings make a row read the same on both servers. Run inside a READ ONLY transaction.
\pset format unaligned
\pset tuples_only on
SET LOCAL TimeZone = 'UTC';
SET LOCAL DateStyle = 'ISO, MDY';
SET LOCAL IntervalStyle = 'postgres';
SET LOCAL extra_float_digits = 3;
SET LOCAL bytea_output = 'hex';
SET LOCAL statement_timeout = 0;

SELECT 'db|version|' || current_setting('server_version_num')::int / 10000
UNION ALL SELECT 'db|timezone|' || reset_val FROM pg_settings WHERE name = 'TimeZone'
UNION ALL SELECT 'db|encoding|' || pg_encoding_to_char(encoding) FROM pg_database WHERE datname = current_database()
UNION ALL SELECT 'db|collate|' || datcollate FROM pg_database WHERE datname = current_database()
UNION ALL SELECT 'db|ctype|' || datctype FROM pg_database WHERE datname = current_database();

SELECT format($q$SELECT %L || count(*) || '|' || coalesce(sum(('x' || left(h, 16))::bit(64)::bigint::numeric), 0)
  || '|' || coalesce(sum(('x' || right(h, 16))::bit(64)::bigint::numeric), 0) FROM (SELECT md5(move_row::text) h FROM %I.%I move_row) s$q$,
  'table|' || schemaname || '.' || tablename || '|', schemaname, tablename)
FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
\gexec

SELECT 'SELECT ''migrations|'' || count(*) || ''|unfinished '' || count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL) FROM public._prisma_migrations'
WHERE to_regclass('public._prisma_migrations') IS NOT NULL
\gexec

SELECT 'column|' || c.oid::regclass || '|' || row_number() OVER (PARTITION BY c.oid ORDER BY a.attnum) || '|' || a.attname || '|' || format_type(a.atttypid, a.atttypmod)
  || '|' || a.attnotnull || '|' || a.attidentity::text || '|' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%';

SELECT 'index|' || pg_get_indexdef(i.indexrelid) || '|' || i.indisvalid || '|' || i.indisunique
FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%';

SELECT 'constraint|' || conrelid::regclass || '|' || conname || '|' || convalidated || '|' || pg_get_constraintdef(c.oid)
FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
WHERE conrelid <> 0 AND n.nspname NOT IN ('pg_catalog', 'information_schema');

SELECT 'sequence|' || schemaname || '.' || sequencename || '|' || data_type || '|' || increment_by || '|' || coalesce(last_value::text, 'unused') FROM pg_sequences;

SELECT 'enum|' || t.typname || '|' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid GROUP BY t.typname;
SELECT 'view|' || schemaname || '.' || viewname || '|' || md5(definition) FROM pg_views WHERE schemaname NOT IN ('pg_catalog', 'information_schema');
SELECT 'trigger|' || md5(pg_get_triggerdef(oid)) FROM pg_trigger WHERE NOT tgisinternal;
SELECT 'function|' || p.proname || '|' || md5(prosrc) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname NOT IN ('pg_catalog', 'information_schema');

-- Sorting: a fixed sample, and the first 2000 names of every table that has names.
SELECT 'order|sample|' || md5(string_agg(v, ',' ORDER BY v)) FROM (VALUES ('a'), ('B'), ('b'), ('A'), ('é'), ('e'), ('Z'), ('_x'), (' x'), ('10'), ('9'), ('अ'), ('क'), ('-'), ('a b'), ('ab')) s(v);
SELECT format($q$SELECT %L || coalesce(md5(string_agg(md5(name), '' ORDER BY n)), 'none') FROM (SELECT name, row_number() OVER (ORDER BY name) n FROM %I.%I WHERE name IS NOT NULL ORDER BY name LIMIT 2000) s$q$,
  'order|' || table_name || '|', table_schema, table_name)
FROM information_schema.columns WHERE column_name = 'name' AND data_type IN ('text', 'character varying') AND table_schema NOT IN ('pg_catalog', 'information_schema')
  AND (table_schema, table_name) IN (SELECT schemaname, tablename FROM pg_tables)
\gexec
