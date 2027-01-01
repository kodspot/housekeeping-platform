#!/usr/bin/env node
'use strict';

/**
 * Moves photos between the two stores the app knows (src/lib/r2.js). Started by
 * infrastructure/photo-store.sh on the server, so no photo passes through any other computer. It is
 * piped into a container of the running version: it may use installed packages only, not src/.
 *   node scripts/copy-photos.js copy   --from main --to second
 *   node scripts/copy-photos.js verify --from main --to second
 *   node scripts/copy-photos.js check
 * copy    copies what the destination does not have, under the same name. Safe to run again. Never
 *         deletes and never overwrites: a different file under the same name is reported.
 * verify  reads every photo from both stores and compares it, then looks up every photo the database
 *         names. Photos missing in both stores are counted apart: they were lost before the move.
 * check   stores and reads one small test file in the main store, and proves that a missing photo is
 *         answered with 404 in each store (without the right to list, it would be 403: no fallback).
 * Settings: as the app's. COPY_TO_KEY_ID / COPY_TO_SECRET: a key that may write to the destination.
 * Output: counts only. Names of photos go to stderr. Exit 1 on any problem.
 */
const crypto = require('node:crypto');
const { S3Client, GetObjectCommand, HeadObjectCommand, PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');

const AT_ONCE = 8;
const env = process.env;

function store(name, keyId, secret) {
  const s = name === 'main'
    ? { endpoint: env.S3_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, region: env.S3_REGION || 'auto', bucket: env.R2_BUCKET_NAME, id: env.R2_ACCESS_KEY_ID, secret: env.R2_SECRET_ACCESS_KEY }
    : { endpoint: env.PHOTOS2_ENDPOINT, region: env.PHOTOS2_REGION, bucket: env.PHOTOS2_BUCKET, id: env.PHOTOS2_KEY_ID, secret: env.PHOTOS2_SECRET };
  if (keyId && secret) { s.id = keyId; s.secret = secret; }
  if (!s.endpoint || !s.region || !s.bucket || !s.id || !s.secret) throw new Error(`the ${name} store is not fully set`);
  const client = new S3Client({
    endpoint: s.endpoint, region: s.region, credentials: { accessKeyId: s.id, secretAccessKey: s.secret }, maxAttempts: 5,
    requestHandler: { connectionTimeout: 10000, requestTimeout: 60000, throwOnRequestTimeout: true, socketTimeout: 60000 } // the last one ends a download that stalls
  });
  return { send: (Command, input) => client.send(new Command({ Bucket: s.bucket, ...input })), bucket: s.bucket, endpoint: s.endpoint };
}

const isMissing = (err) => err.$metadata?.httpStatusCode === 404;
const isDeleted = (err) => err.$response?.headers?.['x-amz-delete-marker'] === 'true';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function list(s) {
  const found = new Map();
  let token;
  do {
    const page = await s.send(ListObjectsV2Command, { Prefix: 'uploads/', ContinuationToken: token });
    for (const o of page.Contents || []) found.set(o.Key, { size: o.Size, etag: o.ETag });
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return found;
}

async function read(s, key) {
  const res = await s.send(GetObjectCommand, { Key: key });
  return { body: Buffer.from(await res.Body.transformToByteArray()), type: res.ContentType, cache: res.CacheControl };
}

// 'there', 'missing' or 'deleted' (removed on purpose in a store that keeps delete markers)
async function look(s, key) {
  try { await s.send(HeadObjectCommand, { Key: key }); return 'there'; } catch (err) {
    if (!isMissing(err)) throw err;
    return isDeleted(err) ? 'deleted' : 'missing';
  }
}

async function same(a, b, key) {
  const x = await read(a, key);
  const y = await read(b, key);
  return x.body.length === y.body.length && x.type === y.type && sha256(x.body) === sha256(y.body);
}

// Runs fn(item) for all items, AT_ONCE at a time; fn returns the name of the count it belongs to.
async function forEach(items, counts, fn) {
  const it = items[Symbol.iterator]();
  let done = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let next = it.next(); !next.done; next = it.next()) {
      const key = next.value;
      let result;
      try { result = await fn(key); } catch (err) { result = 'failed'; console.error(`failed ${key}: ${err.name} ${err.message}`); }
      if (['different', 'not_the_same', 'missing'].includes(result)) console.error(`${result} ${key}`);
      counts[result]++;
      if (++done % 2000 === 0) console.log(`... ${done}`);
    }
  }));
  console.log(Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' '));
}

async function copy(from, to) {
  const [source, target] = [await list(from), await list(to)];
  const counts = { copied: 0, already_there: 0, removed_on_purpose: 0, different: 0, failed: 0 };
  const compare = async (key) => ((await same(from, to, key)) ? 'already_there' : 'different');
  await forEach(source.keys(), counts, async (key) => {
    const [a, b] = [source.get(key), target.get(key)];
    if (b) return a.size !== b.size ? 'different' : a.etag === b.etag ? 'already_there' : compare(key);
    if (await look(to, key) === 'deleted') return 'removed_on_purpose';
    const photo = await read(from, key);
    try {
      // "Only if there is none" is checked by the store itself, so nothing can be overwritten.
      await to.send(PutObjectCommand, { Key: key, Body: photo.body, ContentType: photo.type, CacheControl: photo.cache, IfNoneMatch: '*' });
    } catch (err) {
      if (err.$metadata?.httpStatusCode === 412) return compare(key);
      throw err;
    }
    return 'copied';
  });
  return counts.different + counts.failed === 0;
}

async function verify(from, to, prisma) {
  const [source, target] = [await list(from), await list(to)];
  const counts = { same: 0, not_the_same: 0, missing: 0, removed_on_purpose: 0, failed: 0 };
  await forEach(source.keys(), counts, async (key) => {
    if (target.has(key)) return (await same(from, to, key)) ? 'same' : 'not_the_same';
    // Listed a while ago: a photo saved since then is there now.
    const state = await look(to, key);
    return state === 'deleted' ? 'removed_on_purpose' : state === 'missing' ? 'missing' : (await same(from, to, key)) ? 'same' : 'not_the_same';
  });
  console.log(`only_in_destination=${[...target.keys()].filter((k) => !source.has(k)).length} (new photos since the switch)`);

  const db = { found: 0, missing: 0, already_missing: 0, failed: 0 };
  const keys = await databasePhotos(prisma);
  console.log(`photos the database names: ${keys.size}`);
  await forEach(keys, db, async (key) => {
    if (target.has(key) || await look(to, key) === 'there') return 'found';
    return source.has(key) || await look(from, key) === 'there' ? 'missing' : 'already_missing';
  });
  return counts.not_the_same + counts.missing + counts.failed + db.missing + db.failed === 0;
}

// Every text column with "url" in its name, in every table: a column added later is never forgotten
// (test/copy-photos.test.js checks that all photo columns are named so). Read in pages.
async function databasePhotos(prisma) {
  const columns = await prisma.$queryRawUnsafe(`
    SELECT c.table_name AS t, c.column_name AS c, c.data_type AS type FROM information_schema.columns c
      JOIN information_schema.tables b ON b.table_schema = c.table_schema AND b.table_name = c.table_name AND b.table_type = 'BASE TABLE'
     WHERE c.table_schema = 'public' AND c.column_name ILIKE '%url%' AND c.data_type IN ('text', 'character varying', 'ARRAY')`);
  const q = (name) => `"${name.replace(/"/g, '""')}"`;
  const keys = new Set();
  for (const { t, c, type } of columns) {
    const value = type === 'ARRAY' ? `unnest(${q(c)})` : q(c);
    for (let last = ''; ;) {
      const rows = await prisma.$queryRawUnsafe(
        `SELECT DISTINCT u FROM (SELECT ${value} AS u FROM public.${q(t)}) x WHERE u LIKE '%uploads/%' AND u > $1 ORDER BY u LIMIT 5000`, last);
      for (const { u } of rows) keys.add(u.slice(u.indexOf('uploads/')).split('?')[0]);
      if (rows.length < 5000) break;
      last = rows.at(-1).u;
    }
  }
  return keys;
}

async function check() {
  const stores = [store('main'), ...(env.PHOTOS2_BUCKET ? [store('second')] : [])];
  const main = stores[0];
  // No hospital id starts with an underscore. The same bytes in every store: no conflict for copy.
  const key = 'uploads/_store-check/check.txt';
  await main.send(PutObjectCommand, { Key: key, Body: Buffer.from('ok'), ContentType: 'text/plain' });
  if ((await read(main, key)).body.toString() !== 'ok') throw new Error('the test file came back different');
  for (const s of stores) {
    if (await look(s, 'uploads/_store-check/never-there.txt') === 'there') throw new Error('a file that was never stored was found');
  }
  if (env.S3_ENDPOINT) {
    // Deleting a name that never existed changes no photo; only a bucket with versions answers with a marker.
    const res = await main.send(DeleteObjectCommand, { Key: 'uploads/_store-check/never-there.txt' }).catch((err) => { console.error(err); return {}; });
    if (!res.DeleteMarker) console.log('WARNING: the main store keeps no delete markers (versions off, or the key may not delete): a deleted photo could be shown from the second store');
  }
  console.log(`store test ok: ${stores.length} store(s)`);
  return true;
}

async function run(args) {
  const action = args[0];
  if (action === 'check') return check();
  const option = (name) => args[args.indexOf(name) + 1];
  const [from, to] = [option('--from'), option('--to')];
  if (!['copy', 'verify'].includes(action) || ![from, to].every((x) => ['main', 'second'].includes(x)) || from === to) {
    throw new Error('usage: copy-photos.js copy|verify --from main|second --to main|second, or check');
  }
  const [source, target] = [store(from), store(to, env.COPY_TO_KEY_ID, env.COPY_TO_SECRET)];
  if (source.bucket === target.bucket && source.endpoint === target.endpoint) throw new Error('both are the same store');
  if (action === 'copy') return copy(source, target);
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  try { return await verify(source, target, prisma); } finally { await prisma.$disconnect(); }
}

run(process.argv.slice(2)).then((ok) => {
  console.log(ok ? 'RESULT: ok' : 'RESULT: problem');
  process.exitCode = ok ? 0 : 1;
}, (err) => {
  console.error(err);
  console.log(`RESULT: problem (${err.name})`);
  process.exitCode = 1;
});
