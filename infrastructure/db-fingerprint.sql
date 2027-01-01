-- One line per table: name|rows|two sums of row hashes. Equal lines mean equal content, whatever the
-- order of the rows. Used by backup-db.sh (inside the dump's own snapshot) and restore-db.sh.
SET TimeZone TO 'UTC';
SET DateStyle TO 'ISO, YMD';
SET IntervalStyle TO 'postgres';
SET extra_float_digits TO 3;
SET bytea_output TO 'hex';
SELECT format(
  'SELECT %L, count(*), coalesce(sum((''x'' || left(h, 16))::bit(64)::bigint::numeric), 0), coalesce(sum((''x'' || right(h, 16))::bit(64)::bigint::numeric), 0) FROM (SELECT md5(t::text) AS h FROM public.%I t) x',
  tablename, tablename)
FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename COLLATE "C" \gexec
